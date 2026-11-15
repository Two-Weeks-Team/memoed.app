"""Bounded teardown for the validation command's own child, with failures visible."""
import subprocess


def close_process(process, timeout=3):
    failures = []
    try:
        if process.stdin is not None and not process.stdin.closed:
            process.stdin.close()
    except BaseException as error:
        failures.append(error)
    try:
        status = process.wait(timeout=timeout)
        if status != 0:
            failures.append(RuntimeError(f'owned WASM process exited {status}'))
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait(timeout=timeout)
        failures.append(RuntimeError('owned WASM process exceeded shutdown deadline'))
    finally:
        if process.stdout is not None:
            process.stdout.close()
    if len(failures) == 1:
        raise failures[0]
    if failures:
        raise BaseExceptionGroup('owned WASM teardown failed', failures)


def run_and_close(body, cleanup):
    body_error = None
    try:
        result = body()
    except BaseException as error:
        body_error = error
    try:
        cleanup()
    except BaseException as error:
        if body_error is not None:
            raise BaseExceptionGroup('validation and teardown failed', [body_error, error])
        raise
    if body_error is not None:
        raise body_error
    return result
