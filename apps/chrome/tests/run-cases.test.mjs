import assert from 'node:assert/strict';
import {test} from 'node:test';
import {CASES, COLUMNS, parseNetLog} from '../../../tools/chrome/run-cases.mjs';

// Header of evidence/submission-evidence.csv frozen by route-acceptance.md v1 (feat/m4-01-evidence-tools).
const FROZEN = 'case_id,host,run_id,status,reason,source,app_commit,app_sha256,firebase_project,sdk,toolchain,host_version,model,provenance,locale,prompt_sha256,schema_sha256,policy_sha256,fixture_sha256,model_config_sha256,nonce_sha256,input_sha256,availability_raw,connectivity,requested_mode,consent_cloud,state_injection,fault_origin,server_permits,attempts,auto_retries,app_recalls,outcome,error,fallback_observed,ui_route_label,new_external_actions,started_at,ended_at,sent_before_cancel,consent_revoked,late_response_used,sent_at,cancelled_at,revoked_at,network_status,network_method,ai_requests,ai_payload_bytes,inference_connections,network_ref,network_sha256,evidence_ref,evidence_sha256';

test('runner rows use the frozen CSV header and the frozen Chrome case IDs', () => {
  assert.equal(COLUMNS.join(','), FROZEN);
  // Every runner case is frozen (CHR-CLOUD/EXT-CLOUD joined the table with D-13); none is held apart.
  // CHR-AUTO-CLOUD/CHR-PREFER-LOCAL joined with D-21 (hybrid PREFER_ON_DEVICE on the cloud page).
  assert.deepEqual(Object.keys(CASES).sort(), ['CHR-AUTO-CLOUD','CHR-CANCEL','CHR-CLOUD','CHR-DENY','CHR-FAIL-DEADLINE','CHR-LOCAL','CHR-ONLY',
    'CHR-PREFER-LOCAL','CHR-REVOKE','EXT-CANCEL','EXT-CLOUD','EXT-DENY','EXT-FAIL-COMPANION','EXT-LOCAL','EXT-REVOKE']);
  assert.deepEqual([CASES['CHR-AUTO-CLOUD'].klass, CASES['CHR-AUTO-CLOUD'].needs], ['AUTO_CLOUD', 'api_missing']);
  assert.deepEqual([CASES['CHR-PREFER-LOCAL'].klass, CASES['CHR-PREFER-LOCAL'].needs], ['PREFER_LOCAL', 'available']);
  assert.ok(Object.values(CASES).every(c => !('proposed' in c)));
});

const constants = {logEventTypes: {URL_REQUEST_START_JOB: 1, UPLOAD_DATA_STREAM_INIT: 2, SSL_CONNECT: 3, SOCKET_POOL_CONNECT_JOB_CREATED: 4},
  logSourceType: {URL_REQUEST: 1, SOCKET: 2, TRANSPORT_CONNECT_JOB: 3}};
const event = (type, id, sourceType, params) => ({type, source: {id, type: sourceType}, phase: 0, time: '1', params});

test('NetLog: AI requests, upload bytes and connections are counted apart from operational traffic', () => {
  const log = {constants, events: [
    event(1, 10, 1, {url: 'https://firebasevertexai.googleapis.com/v1beta/projects/x/models/m:generateContent', method: 'POST'}),
    event(2, 10, 1, {total_size: 812, is_chunked: false}),
    event(1, 11, 1, {url: 'https://firebasevertexai.googleapis.com/v1beta/projects/x/models/m:countTokens', method: 'POST'}),
    event(2, 11, 1, {total_size: 300, is_chunked: false}),
    event(4, 20, 3, {group_name: 'ssl/firebasevertexai.googleapis.com:443'}),
    event(1, 12, 1, {url: 'https://content-firebaseappcheck.googleapis.com/v1/x:exchangeRecaptchaV3Token', method: 'POST'}),
    event(1, 13, 1, {url: 'https://api.memoed.test/v0/authority', method: 'POST'}),
    event(1, 14, 1, {url: 'https://memoed-app-20261125.web.app/main.js', method: 'GET'}),
    event(1, 15, 1, {url: 'https://edgedl.me.gvt1.com/edgedl/model.crx', method: 'GET'}),
  ]};
  const {counts, other, generation} = parseNetLog(JSON.stringify(log), {authorityHost: 'api.memoed.test'});
  assert.deepEqual(counts, {ai_requests: 2, ai_payload_bytes: 1112, inference_connections: 1});
  // Of the two AI requests only generateContent is a generation; countTokens is not (PREFER_LOCAL judges this).
  assert.equal(generation, 1);
  assert.equal(other.app_check.requests, 1);
  assert.equal(other.authority.requests, 1);
  assert.equal(other.hosting.requests, 1);
  assert.equal(other.model_download.requests, 1);
});

test('NetLog: a capture cut off by a crash still parses; a local-only run counts zero', () => {
  const text = JSON.stringify({constants, events: [event(1, 1, 1, {url: 'http://127.0.0.1:9/article', method: 'GET'})]}).replace(/\]\}$/, ',\n');
  const {counts, other} = parseNetLog(text);
  assert.deepEqual(counts, {ai_requests: 0, ai_payload_bytes: 0, inference_connections: 0});
  assert.equal(other.local.requests, 1);
});

test('NetLog: a PREFER run answered on the device shows countTokens only, no generation', () => {
  const log = {constants, events: [
    event(1, 10, 1, {url: 'https://firebasevertexai.googleapis.com/v1beta/projects/x/models/m:countTokens', method: 'POST'}),
    event(2, 10, 1, {total_size: 300, is_chunked: false}),
  ]};
  const {counts, generation} = parseNetLog(JSON.stringify(log));
  assert.equal(counts.ai_requests, 1);
  assert.equal(generation, 0);
  const streamed = {constants, events: [event(1, 11, 1, {url: 'https://firebasevertexai.googleapis.com/v1beta/m:streamGenerateContent?alt=sse', method: 'POST'})]};
  assert.equal(parseNetLog(JSON.stringify(streamed)).generation, 1);
  // Chrome sends a CORS preflight before the cloud POST (observed 2026-11-26): only the POST is a generation.
  const preflighted = {constants, events: [
    event(1, 12, 1, {url: 'https://firebasevertexai.googleapis.com/v1beta/m:generateContent', method: 'OPTIONS'}),
    event(1, 13, 1, {url: 'https://firebasevertexai.googleapis.com/v1beta/m:generateContent', method: 'POST'}),
  ]};
  assert.equal(parseNetLog(JSON.stringify(preflighted)).generation, 1);
});
