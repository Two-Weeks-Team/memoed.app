"""Convert an existing normal-app metadata export; never runs a device or inference."""
import argparse
import csv
import hashlib
import importlib.util
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
spec = importlib.util.spec_from_file_location('route_checker', ROOT / 'tools/evidence/check_route_evidence.py')
checker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checker)


def number(value):
    return str(value) if type(value) is int and value >= 0 else 'UNKNOWN'


def app_recalls(diagnostics):
    """Direct host cloud calls after PREFER, from the complete bounded Core dispatch history.

    SDK-internal fallback/retries are not extra app calls and are never inferred from final cloud provenance.
    An incomplete history, failed/unknown dispatch or missing task/mode remains UNKNOWN.
    """
    traces = diagnostics.get('traces', [])
    if (diagnostics.get('traceHistoryComplete') is not True or diagnostics.get('status') != 'completed'
            or (diagnostics.get('ledger') or {}).get('logicalCalls') != len(traces) or not traces):
        return 'UNKNOWN'
    preferred, recalls = set(), 0
    for trace in traces:
        request = trace.get('request', {})
        task, mode = request.get('task'), request.get('mode')
        if (task not in ('plan', 'explain') or mode not in ('only_on_device', 'only_in_cloud', 'prefer_on_device')
                or trace.get('provenance') not in ('on_device', 'in_cloud') or not trace.get('observation') or trace.get('error')):
            return 'UNKNOWN'
        if mode == 'only_in_cloud' and task in preferred:
            recalls += 1
        if mode == 'prefer_on_device':
            preferred.add(task)
    return str(recalls)


def convert(metadata, diagnostics, server=None, network=None):
    if metadata.get('case_id') not in ('AND-LOCAL', 'AND-PREFER-LOCAL'):
        raise ValueError('Only Android local text and typed PREFER exports are supported')
    if diagnostics.get('schema') != 'memoed-question-diagnostics/v1' or not diagnostics.get('runId'):
        raise ValueError('Normal-app question diagnostics with a runId are required')
    traces = diagnostics.get('traces', [])
    if any(t.get('request', {}).get('runId') != diagnostics['runId'] for t in traces):
        raise ValueError('Foreign trace in app export')
    row = {key: str(metadata.get(key, '')) for key in checker.COLUMNS}
    row['host'] = 'android'
    last = traces[-1] if traces else {}
    row['provenance'] = last.get('provenance') if last.get('provenance') in ('on_device', 'in_cloud') else 'UNVERIFIABLE'
    row['model'] = (last.get('observation') or {}).get('modelId') or 'UNVERIFIABLE'
    ledger = diagnostics.get('ledger') or {}
    local, cloud = ledger.get('observedLocal'), ledger.get('observedCloud')
    row['attempts'] = number(local + cloud) if (type(local) is int and type(cloud) is int and ledger.get('unknown') == 0) else 'UNKNOWN'
    row['auto_retries'] = number(diagnostics.get('autoRetries'))
    row['app_recalls'] = app_recalls(diagnostics)
    row['server_permits'] = (str(sum(e.get('kind') == 'permit' for e in server.get('events', [])
                                   if e.get('run_id') == diagnostics['runId']))
                             if server and server.get('schema') == 'memoed-authority-export/v1' else 'UNKNOWN')
    observed = network and network.get('status') == 'observed'
    row['network_status'] = 'observed' if observed else 'UNKNOWN'
    row['network_method'] = network.get('method', 'none') if observed else 'none'
    for key in checker.NETWORK_COUNTS:
        row[key] = number(network.get(key)) if observed else 'UNKNOWN'
    mode = last.get('request', {}).get('mode')
    row['fallback_observed'] = ('true' if row['provenance'] == 'in_cloud' else 'false') if (
        mode == 'prefer_on_device' and row['provenance'] != 'UNVERIFIABLE') else 'UNKNOWN'
    required = ('attempts', 'server_permits', *checker.NETWORK_COUNTS)
    if row['case_id'] == 'AND-PREFER-LOCAL':
        required += ('app_recalls',)
    missing = [key for key in required if row[key] == 'UNKNOWN']
    if row['model'] == 'UNVERIFIABLE':
        missing.append('model')
    if not observed:
        missing.append('independent network')
    if missing and row['status'] not in ('FAIL', 'BLOCKED'):
        row['status'] = 'NOT_RUN'
        row['reason'] = 'Missing actual observations: ' + ', '.join(missing)
    return row


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--metadata', required=True, type=Path, help='Captured run/build/packet/UI CSV fields as JSON; no defaults')
    parser.add_argument('--diagnostics', required=True, type=Path, help='Existing question-diagnostics.json from the normal app')
    parser.add_argument('--server', type=Path, help='Existing memoed-authority-export/v1 for this run')
    parser.add_argument('--network', type=Path, help='Existing independent per-run network JSON, including PREFER generation/countTokens/preflight split')
    parser.add_argument('--evidence-root', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path, help='New single-row CSV; refuses overwrite')
    args = parser.parse_args()
    read = lambda p: json.loads(p.read_text()) if p else None
    metadata, diagnostics, server, network = map(read, (args.metadata, args.diagnostics, args.server, args.network))
    row = convert(metadata, diagnostics, server, network)
    if not checker.RUN_ID.fullmatch(row['run_id']):
        parser.error('metadata.run_id must be a new frozen-format route run ID')
    base = Path('runs') / row['run_id']
    destination = args.evidence_root / base
    destination.mkdir(parents=True, exist_ok=False)
    record = {key: row[key] for key in ('run_id', 'case_id', 'host', 'prompt_sha256', 'nonce_sha256')}
    record.update(authority_run_id=diagnostics['runId'], diagnostics_ref=str(base / 'app-diagnostics.json'),
                  diagnostics_sha256=hashlib.sha256(args.diagnostics.read_bytes()).hexdigest())
    (destination / 'app-diagnostics.json').write_bytes(args.diagnostics.read_bytes())
    network = network or {'run_id': row['run_id'], 'status': 'UNKNOWN', 'method': 'none',
                          **{key: 'UNKNOWN' for key in checker.NETWORK_COUNTS}, 'reason': 'Independent capture not supplied'}
    if network.get('run_id') != row['run_id']:
        parser.error('network belongs to another route run')
    for name, value, column in (('run.json', record, 'evidence'), ('network.json', network, 'network')):
        path = destination / name
        path.write_text(json.dumps(value, ensure_ascii=False, sort_keys=True) + '\n')
        row[column + '_ref'] = str(base / name)
        row[column + '_sha256'] = hashlib.sha256(path.read_bytes()).hexdigest()
    with args.output.open('x', newline='') as handle:
        writer = csv.DictWriter(handle, fieldnames=checker.COLUMNS)
        writer.writeheader()
        writer.writerow(row)
    print(row['status'] + ': ' + row['reason'])


if __name__ == '__main__':
    main()
