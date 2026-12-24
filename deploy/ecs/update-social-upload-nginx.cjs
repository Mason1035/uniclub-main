const fs = require('node:fs');

// Five attachments at the existing 50 MiB per-file maximum, plus multipart
// overhead. Other endpoints retain their existing 10 MiB request limit.
const uploadLocation = String.raw`# BEGIN CLASSHUB SOCIAL UPLOAD
location ~ ^/api/social/posts(?:/|$) {
    add_header X-Robots-Tag "noindex, nofollow, noarchive" always;
    add_header Cache-Control "private, no-store" always;
    add_header X-Content-Type-Options nosniff always;
    add_header Referrer-Policy strict-origin-when-cross-origin always;
    client_max_body_size 251m;
    limit_conn classhub_media 8;
    limit_conn_status 429;
    client_body_timeout 45s;
    proxy_request_buffering off;
    proxy_pass http://127.0.0.1:5050;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 120s;
    proxy_buffering off;
}
# END CLASSHUB SOCIAL UPLOAD
`;

const streamZone = `# BEGIN CLASSHUB MEDIA LIMIT
map $request_method $classhub_media_key {
    default "";
    POST upload;
    PUT upload;
}
limit_conn_zone $classhub_media_key zone=classhub_media:256k;
# END CLASSHUB MEDIA LIMIT
`;

function updateSocialUploadConfig(config) {
  config = config.replace(/^# BEGIN CLASSHUB MEDIA LIMIT\n[\s\S]*?^# END CLASSHUB MEDIA LIMIT\n\n?/gm, '');
  const withoutManagedBlock = config.replace(
    /^[ \t]*# BEGIN CLASSHUB SOCIAL UPLOAD\n[\s\S]*?^[ \t]*# END CLASSHUB SOCIAL UPLOAD\n\n?/gm,
    ''
  );
  let count = 0;
  const updated = withoutManagedBlock.replace(/^([ \t]*)location\s+\/api\/\s*\{/gm, (match, indent) => {
    count++;
    return uploadLocation.trimEnd().split('\n').map(line => indent + line).join('\n') + '\n\n' + match;
  });
  if (!count) throw new Error('ClassHub Nginx API location not found; configuration was not changed.');
  return streamZone + '\n' + updated;
}

if (require.main === module) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output || input === output) throw new Error('Supply separate input and candidate config paths.');
  fs.writeFileSync(output, updateSocialUploadConfig(fs.readFileSync(input, 'utf8')));
}

module.exports = { updateSocialUploadConfig };
