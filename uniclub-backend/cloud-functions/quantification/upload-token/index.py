"""Private ClassHub upload authority. Role signing keys never enter a response."""
import base64
import hmac
import json
import os
import re
from urllib.parse import parse_qs


def response(status, **data):
    return {"statusCode": status,
            "headers": {"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"},
            "body": json.dumps({"success": status == 200, **data}, ensure_ascii=False)}


def require(ok):
    if not ok:
        raise ValueError("Invalid request")


def client():
    from qcloud_cos import CosConfig, CosS3Client
    return CosS3Client(CosConfig(Region=os.environ["COS_REGION"], Scheme="https",
                                SecretId=os.environ["TENCENTCLOUD_SECRETID"],
                                SecretKey=os.environ["TENCENTCLOUD_SECRETKEY"],
                                Token=os.environ["TENCENTCLOUD_SESSIONTOKEN"]))


def run(body, bucket, prefix, activity):
    key = body.get("key")
    require(isinstance(key, str) and key.startswith(prefix) and len(key) <= 1024 and ".." not in key)
    tail = key[len(prefix):]
    if activity:
        require(re.fullmatch(r"[a-f0-9]{24}/(?:cover|photos)/[a-f0-9]{24}(?:-thumb)?\.(?:jpg|png|webp)", tail))
    else:
        require(re.fullmatch(r"(?:[^/\\\x00-\x1f\x7f]{1,200}|[a-f0-9]{24}/[a-f0-9]{24}/(?:staging|submitted)/[a-f0-9]{24})\.zip", tail, re.I))
    operation = body.get("operation")
    target = {"Bucket": bucket, "Key": key}
    multipart = body.get("multipartId") or ""
    require(isinstance(multipart, str) and (not multipart or re.fullmatch(r"[a-zA-Z0-9+=._/-]{1,512}", multipart)))
    if activity:
        require(operation == "put" and not multipart)
    if operation == "restore":
        # Only the server's legacy staging recovery streams a full ZIP in one PUT.
        require(not activity and not multipart and "/" not in tail)
    if operation in ("put", "init", "restore"):
        upload = body.get("uploadId")
        require(isinstance(upload, str) and re.fullmatch(r"[a-f0-9]{24}", upload))
        metadata = {"x-cos-meta-classhub-upload": upload}
        if operation == "init":
            require(not multipart)
            result = client().create_multipart_upload(**target, ACL="private", ContentType="application/zip",
                                                      ForbidOverwrite="true", Metadata=metadata)
            return {"UploadId": result["UploadId"]}
        length = body.get("size")
        limit = 10 if activity else (500 if operation == "restore" else 20)
        require(type(length) is int and 0 < length <= limit * 1024 * 1024)
        mime = {"jpg": "image/jpeg", "webp": "image/webp", "png": "image/png", "zip": "application/zip"}[key.rsplit(".", 1)[-1].lower()]
        headers = {"Content-Type": mime, "Content-Length": str(length)}
        params = {"x-cos-security-token": os.environ["TENCENTCLOUD_SESSIONTOKEN"]}
        if multipart:
            part = body.get("partNumber")
            require(type(part) is int and 1 <= part <= 25)
            params.update(uploadId=multipart, partNumber=str(part))
        else:
            headers.update({"x-cos-acl": "private", "x-cos-forbid-overwrite": "true", **metadata})
        url = client().get_presigned_url(**target, Method="PUT", Expired=300, Headers=headers, Params=params, SignHost=True)
        return {"Url": url}
    require(multipart)
    target["UploadId"] = multipart
    if operation == "parts":
        marker = body.get("marker") or 0
        require(str(marker).isdigit() and 0 <= int(marker) <= 25)
        result = client().list_parts(**target, PartNumberMarker=int(marker), MaxParts=1000)
        parts = result.get("Part") or []
        if isinstance(parts, dict):
            parts = [parts]
        return {"Part": [{k: item[k] for k in ("PartNumber", "Size", "ETag")} for item in parts],
                "IsTruncated": result.get("IsTruncated", False), "NextPartNumberMarker": result.get("NextPartNumberMarker")}
    if operation == "complete":
        parts = body.get("parts")
        require(isinstance(parts, list) and 1 <= len(parts) <= 25)
        for number, part in enumerate(parts, 1):
            require(isinstance(part, dict) and set(part) == {"ETag", "PartNumber"} and
                    type(part["PartNumber"]) is int and part["PartNumber"] == number)
            require(isinstance(part["ETag"], str) and re.fullmatch(r'"?[a-fA-F0-9-]{1,128}"?', part["ETag"]))
        client().complete_multipart_upload(**target, MultipartUpload={"Part": parts}, ForbidOverwrite="true")
    elif operation == "abort":
        client().abort_multipart_upload(**target)
    else:
        raise ValueError("Invalid action")
    return {}


def main_handler(event, context):
    secret = os.environ.get("CLASSHUB_SCF_AUTH_SECRET", "")
    headers = event.get("headers") or {}
    supplied = next((str(value) for key, value in headers.items()
                     if key.lower() == "x-classhub-service-auth"), "") if isinstance(headers, dict) else ""
    if len(secret.strip()) < 32 or not hmac.compare_digest(secret.encode(), supplied.encode()):
        return response(403, error="Forbidden")
    bucket, region = os.environ.get("COS_BUCKET", ""), os.environ.get("COS_REGION", "")
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,61}-[0-9]{5,20}", bucket) or not re.fullmatch(r"ap-[a-z0-9-]{2,30}", region):
        return response(503, error="Storage unavailable")
    query = event.get("queryString") or event.get("queryStringParameters") or {}
    if isinstance(query, str):
        query = {key: values[0] for key, values in parse_qs(query).items() if len(values) == 1}
    if not isinstance(query, dict):
        return response(400, error="Invalid parameters")
    business = query.get("business", "quantification")
    prefix = query.get("prefix", "quantification/")
    allowed = [p.strip() for p in os.environ.get("COS_QUANTIFICATION_PREFIXES", "quantification/").split(",")]
    if (query.get("bucket") != bucket or query.get("region") != region or
            not isinstance(prefix, str) or len(prefix) > 128 or not re.fullmatch(r"(?:[a-zA-Z0-9_-]{1,63}/){1,4}", prefix) or
            not ((business == "activity" and prefix == "activity/") or
                 (business == "quantification" and prefix in allowed and not prefix.startswith("activity/")))):
        return response(403, error="Forbidden")
    if not all(os.environ.get("TENCENTCLOUD_" + k) for k in ("SECRETID", "SECRETKEY", "SESSIONTOKEN")):
        return response(503, error="Storage unavailable")
    meta = dict(integrationVersion=3, secured=True, business=business, bucket=bucket, region=region)
    method = event.get("httpMethod", "").upper()
    if method == "GET":
        return response(200, **meta)
    if method != "POST":
        return response(405, error="Method not allowed")
    try:
        raw = event.get("body")
        require(isinstance(raw, str) and len(raw) <= 32768)
        body = json.loads(base64.b64decode(raw, validate=True) if event.get("isBase64Encoded") else raw)
        require(isinstance(body, dict))
        return response(200, **meta, result=run(body, bucket, prefix, business == "activity"))
    except (ValueError, TypeError):
        return response(400, error="Invalid operation")
    except Exception as error:
        status = getattr(error, "get_status_code", lambda: 502)()
        return response(status if status in (404, 409, 412) else 502, error="Storage unavailable")
