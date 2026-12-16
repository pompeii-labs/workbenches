UPDATE run_requests
SET request = json_remove(
    json_set(request, '$.auth', json_extract(request, '$.connection')),
    '$.connection'
)
WHERE json_type(request, '$.connection') = 'text'
  AND json_type(request, '$.auth') IS NULL;
