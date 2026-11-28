export async function runDemoQuestion({ lease, source, question, signal, isCurrent, run }) {
  if (signal.aborted || !lease.canMutate()) return null;
  let answer;
  try {
    answer = await run({
      id: crypto.randomUUID(),
      deadline: lease.hardEndsAt,
      locale: 'en',
      question,
      excerpt: source.text,
    }, signal, source.role);
  } catch {
    answer = { status: 'failed' };
  }
  if (signal.aborted || !lease.canMutate() || !await lease.confirm() ||
      signal.aborted || !lease.canMutate()) return null;
  if (!isCurrent()) return { status: 'source_changed' };
  return answer.status === 'answered' ? { ...answer, sourceId: source.id } : answer;
}
