-- Static v2 journal rows for the desktop-launch SQLite fixture at sequence 10.
INSERT INTO orchestration_events (sequence, event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version)
SELECT 11, 'legacy-share-expired', 'thread', stream_id, 4, 'thread.metadata-updated', '2026-10-27T10:03:00.000Z', 'user',
  json_set(payload_json, '$.updatedAt', '2026-10-27T10:03:00.000Z', '$.guestShare', json('{"id":"legacy-share-expired","host":"guest.example.test","createdAt":"2026-10-27T10:03:00.000Z","expiresAt":"2026-10-28T10:03:00.000Z","guestName":null,"messages":[]}')), '{}', 2
FROM orchestration_events WHERE sequence = 4;

INSERT INTO orchestration_events (sequence, event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version)
SELECT 12, 'legacy-share-active', 'thread', stream_id, 6, 'thread.metadata-updated', '2026-10-27T10:03:00.000Z', 'user',
  json_set(payload_json, '$.updatedAt', '2026-10-27T10:03:00.000Z', '$.guestShare', json('{"id":"legacy-share-active","host":"guest.example.test","createdAt":"2026-10-27T10:03:00.000Z","expiresAt":"2099-10-27T10:03:00.000Z","guestName":null,"messages":[]}')), '{}', 2
FROM orchestration_events WHERE sequence = 10;

INSERT INTO orchestration_events (sequence, event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at, actor_kind, payload_json, metadata_json, application_event_version)
VALUES
  (13, 'legacy-remote-delegation', 'thread', 'launch-check-thread', 7, 'subagent.updated', '2026-10-27T10:03:00.000Z', 'agent', '{"id":"legacy-remote-task","threadId":"launch-check-thread","runId":null,"parentNodeId":"legacy-parent-node","origin":"app_owned","createdBy":"agent","driver":"codex","providerInstanceId":"codex","providerThreadId":null,"childThreadId":null,"remoteChild":{"environmentId":"legacy-peer-active","threadId":"remote-thread-1","label":"Simulator host","stoppedThere":true},"nativeTaskRef":null,"prompt":"Check the app on the linked machine.","title":"Verify mobile","model":null,"status":"completed","result":"Checked","startedAt":"2026-10-27T10:03:00.000Z","completedAt":"2026-10-27T10:03:00.000Z","updatedAt":"2026-10-27T10:03:00.000Z"}', '{}', 2),
  (14, 'legacy-link-request', 'thread', 'launch-check-thread', 8, 'turn-item.updated', '2026-10-27T10:03:00.000Z', 'agent', '{"threadId":"launch-check-thread","runId":null,"nodeId":null,"providerThreadId":null,"providerTurnId":null,"nativeItemRef":null,"parentItemId":null,"status":"completed","title":null,"startedAt":"2026-10-27T10:03:00.000Z","completedAt":"2026-10-27T10:03:00.000Z","updatedAt":"2026-10-27T10:03:00.000Z","id":"legacy-link-request","ordinal":3,"type":"link_request","url":"https://peer.example.test","reason":"Check the app on the linked machine.","linkStatus":"linked","linkedEnvironmentId":"legacy-peer-active","linkedLabel":"Simulator host","linkedAccess":"auto"}', '{}', 2),
  (15, 'legacy-android-device', 'thread', 'launch-check-thread', 9, 'turn-item.updated', '2026-10-27T10:03:00.000Z', 'agent', '{"threadId":"launch-check-thread","runId":null,"nodeId":null,"providerThreadId":null,"providerTurnId":null,"nativeItemRef":null,"parentItemId":null,"status":"completed","title":null,"startedAt":"2026-10-27T10:03:00.000Z","completedAt":"2026-10-27T10:03:00.000Z","updatedAt":"2026-10-27T10:03:00.000Z","id":"legacy-android-device","ordinal":4,"type":"dynamic_tool","toolName":"device_open","input":{"platform":"android","deviceId":"Pixel_API_35"},"output":{"device":{"id":"Pixel_API_35","platform":"android"}}}', '{}', 2);

INSERT INTO peer_environment_links
  (environment_id, secret_name, label, urls_json, access, linked_at, expires_at, last_reached_at, last_error)
VALUES
  ('legacy-peer-active', 'fixture-active', 'Simulator host', '["https://peer.example.test"]', 'auto', '2026-10-27T10:03:00.000Z', '2099-10-27T10:03:00.000Z', '2026-10-27T10:03:00.000Z', NULL),
  ('legacy-peer-expired', 'fixture-expired', 'Old host', '["https://old-peer.example.test"]', 'approval-required', '2026-10-27T10:03:00.000Z', '2026-10-28T10:03:00.000Z', NULL, 'unreachable');
