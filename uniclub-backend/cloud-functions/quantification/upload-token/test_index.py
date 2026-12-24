import json
import os
import unittest
import time
from unittest.mock import patch
from urllib.parse import urlparse, parse_qs
from index import main_handler


class HandlerTest(unittest.TestCase):
    def setUp(self):
        self.secret = "isolated-service-auth-32-characters-only"
        self.env = dict(TENCENTCLOUD_SECRETID="test-id", TENCENTCLOUD_SECRETKEY="isolated-signing-key",
                        TENCENTCLOUD_SESSIONTOKEN="test-session", CLASSHUB_SCF_AUTH_SECRET=self.secret,
                        COS_BUCKET="isolated-classhub-1234567890", COS_REGION="ap-guangzhou")
        self.target = {"bucket": self.env["COS_BUCKET"], "region": self.env["COS_REGION"],
                       "business": "quantification", "prefix": "quantification/"}
        self.put = dict(key="quantification/文件.zip", operation="put", size=22, uploadId="1"*24)

    def request(self, expected, *, auth=None, method="GET", body=None, target=None, env=None):
        event = {"httpMethod": method, "queryString": target or self.target, "body": json.dumps(body),
                 "headers": {"X-ClassHub-Service-Auth": self.secret if auth is None else auth}}
        with patch.dict(os.environ, self.env if env is None else env, clear=True):
            result = main_handler(event, None)
        self.assertEqual(result["statusCode"], expected)
        self.assertEqual(result["headers"]["Cache-Control"], "no-store")
        for value in ("credentials", "TmpSecretKey", self.secret, "isolated-signing-key"):
            self.assertNotIn(value, result["body"])
        return json.loads(result["body"])

    def test_missing_weak_or_incorrect_service_auth_never_enters_sdk(self):
        with patch("index.client") as sdk:
            for secret in ("", "short", " "*36):
                self.request(403, auth=secret, env={**self.env, "CLASSHUB_SCF_AUTH_SECRET": secret})
            for auth in ("", "wrong", "错误鉴权", self.secret+"é"):
                self.request(403, auth=auth)
                self.request(403, method="POST", auth=auth, body=self.put)
            sdk.assert_not_called()

    def test_health_never_returns_role_credentials_even_with_valid_auth(self):
        data = self.request(200)
        self.assertTrue(data["secured"])
        self.assertEqual(data["integrationVersion"], 3)
        self.assertNotIn("test-session", str(data))
        self.request(405, method="DELETE")

    def test_missing_role_and_storage_configuration_fail_closed(self):
        for field in ("COS_BUCKET", "COS_REGION", "TENCENTCLOUD_SECRETKEY", "TENCENTCLOUD_SESSIONTOKEN"):
            self.request(503, env={**self.env, field: ""})

    def test_fixed_target_operation_and_scope(self):
        for changes in ({"bucket": "../bad"}, {"bucket": "another-1234567890"}, {"region": "ap-beijing"},
                        {"prefix": "activity/"}, {"prefix": "other/"}, {"business": "activity"}):
            self.request(403, target={**self.target, **changes})
        with patch("index.client") as sdk:
            for changes in ({"key": "quantification/../file.zip"}, {"key": "activity/image.png"},
                            {"operation": "read"}, {"size": 0}, {"size": 999999999},
                            {"multipartId": "part", "partNumber": 26}, {"operation": "delete"}):
                self.request(400, method="POST", body={**self.put, **changes})
            sdk.assert_not_called()

    def test_legacy_zip_recovery_does_not_raise_part_limits(self):
        large = {**self.put, "size": 500 * 1024 * 1024}
        self.request(400, method="POST", body=large)
        recovery = {**large, "operation": "restore"}
        self.request(200, method="POST", body=recovery)
        self.request(400, method="POST", body={**recovery, "size": large["size"] + 1})
        self.request(400, method="POST", body={**recovery, "multipartId": "session", "partNumber": 1})

    def test_sdk_generates_short_exact_put_and_part_urls_without_network(self):
        for extra in ({}, {"multipartId": "session", "partNumber": 2}):
            result = self.request(200, method="POST", body={**self.put, **extra})["result"]
            url = urlparse(result["Url"])
            self.assertEqual(url.scheme, "https")
            self.assertEqual(url.hostname, self.env["COS_BUCKET"]+".cos.ap-guangzhou.myqcloud.com")
            signed = parse_qs(url.query)
            start, end = map(int, signed["q-key-time"][0].split(";"))
            # COS backdates the validity start by 60 seconds for clock skew.
            self.assertEqual(end - start, 360)
            self.assertTrue(295 <= end - int(time.time()) <= 300)
            for header in ("content-length", "host", "content-type"):
                self.assertIn(header, signed["q-header-list"][0])
            self.assertIn("x-cos-security-token", signed)
            if extra:
                self.assertEqual(signed["partNumber"], ["2"])
                self.assertIn("uploadid", signed["q-url-param-list"][0])
            else:
                self.assertIn("x-cos-forbid-overwrite", signed["q-header-list"][0])

    def test_activity_requires_protected_activity_scope_and_signed_size(self):
        target = {**self.target, "business": "activity", "prefix": "activity/"}
        body = {**self.put, "key": "activity/"+"a"*24+"/photos/"+"b"*24+".webp"}
        self.request(403, auth="", target=target, body=body, method="POST")
        self.request(400, method="POST", target=target, body=self.put)
        data = self.request(200, method="POST", target=target, body=body)
        self.assertIn("content-length", parse_qs(urlparse(data["result"]["Url"]).query)["q-header-list"][0])

    def test_multipart_scopes_are_bound_and_result_is_minimal(self):
        with patch("index.client") as sdk:
            sdk.return_value.create_multipart_upload.return_value = {"UploadId": "session", "Ignored": True}
            start = self.request(200, method="POST", body={**self.put, "operation": "init"})
            self.assertEqual(start["result"], {"UploadId": "session"})
            data = {**self.put, "multipartId": "session"}
            sdk.return_value.list_parts.return_value = {"Part": {"ETag": "aabb", "PartNumber": 1, "Size": 22}}
            parts = self.request(200, method="POST", body={**data, "operation": "parts"})["result"]
            self.assertEqual(parts["Part"][0]["Size"], 22)
            self.request(200, method="POST", body={**data, "operation": "complete", "parts": [{"ETag": "aabb", "PartNumber": 1}]})
            sdk.return_value.complete_multipart_upload.assert_called_once()
            self.request(200, method="POST", body={**data, "operation": "abort"})
            sdk.return_value.abort_multipart_upload.assert_called_once_with(
                Bucket=self.env["COS_BUCKET"], Key=self.put["key"], UploadId="session")


if __name__ == "__main__":
    unittest.main()
