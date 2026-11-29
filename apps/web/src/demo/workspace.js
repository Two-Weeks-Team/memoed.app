import { getDisplayExcerpt, searchSources } from '/workspace/data.js';
import { runDemoQuestion } from './ai-question.js';

const STORAGE_PREFIX = 'memoed.demo.state.v1:';
const LABELS = {
  publicReference: 'Public CC0 reference',
  syntheticNote: 'Fictional personal note',
  syntheticReading: 'Fictional saved reading',
  sessionNote: 'Your temporary note',
};

export function clearDemoWorkspace() {
  for (let index = sessionStorage.length - 1; index >= 0; index--) {
    const key = sessionStorage.key(index);
    if (key?.startsWith(STORAGE_PREFIX)) sessionStorage.removeItem(key);
  }
}

export function createDemoWorkspace({ seed, storageNamespace, canMutate }) {
  const key = STORAGE_PREFIX + storageNamespace;
  const byId = new Map(seed.sources.map((source) => [source.id, source]));
  const empty = {
    corrections: {},
    notes: [],
    preparation: seed.initialPreparation.map(({ sourceId, title }) => ({
      sourceId, title, reviewed: byId.get(sourceId).excerpt,
    })),
    searchQuery: '', searchScope: 'all',
  };
  for (let index = sessionStorage.length - 1; index >= 0; index--) {
    const found = sessionStorage.key(index);
    if (found?.startsWith(STORAGE_PREFIX) && found !== key) sessionStorage.removeItem(found);
  }
  let state = empty;
  try {
    const previous = JSON.parse(sessionStorage.getItem(key));
    if (previous?.seedRevision === seed.seedRevision && Array.isArray(previous.notes) && Array.isArray(previous.preparation)) {
      state = previous;
    }
  } catch {
    sessionStorage.removeItem(key);
  }
  const source = (id) => byId.get(id) || state.notes.find((note) => note.id === id);
  const excerpt = (item) => getDisplayExcerpt(item, state);
  function write(update) {
    if (!canMutate()) return false;
    const next = { ...state, ...update, seedRevision: seed.seedRevision };
    sessionStorage.setItem(key, JSON.stringify(next));
    state = next;
    return true;
  }

  return {
    source,
    excerpt,
    correction: (id) => state.corrections?.[id],
    get query() { return state.searchQuery; },
    get scope() { return state.searchScope; },
    get preparation() { return state.preparation; },
    search(query, scope) {
      if (!write({ searchQuery: query, searchScope: scope })) return [];
      return this.results();
    },
    results() {
      const sources = [...state.notes, ...seed.sources];
      if (!state.searchQuery.trim()) return sources.filter((item) =>
        state.searchScope === 'all' || (state.searchScope === 'mine') === (item.origin === 'ownCapture'));
      return searchSources({ ...state, sources, removedSourceIds: [] });
    },
    addNote(title, text) {
      if (!title.trim() || !text.trim()) return false;
      return write({ notes: [{ id: crypto.randomUUID(), title: title.trim(), excerpt: text.trim(),
        originalText: text.trim(), origin: 'ownCapture', sourceRole: 'sessionNote', kind: 'note' }, ...state.notes] });
    },
    correct(id, text) {
      if (!source(id) || !text.trim()) return false;
      return write({ corrections: { ...state.corrections, [id]: { text: text.trim() } } });
    },
    prepare(id) {
      const item = source(id);
      if (!item || state.preparation.some((entry) => entry.sourceId === id)) return false;
      return write({ preparation: [...state.preparation, { sourceId: id, title: item.title, reviewed: excerpt(item) }] });
    },
    review(id) {
      const item = source(id);
      if (!item) return false;
      return write({ preparation: state.preparation.map((entry) =>
        entry.sourceId === id ? { ...entry, reviewed: excerpt(item) } : entry) });
    },
  };
}

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function sourceLabel(source) {
  const label = node('p', LABELS[source.sourceRole], 'source-label');
  label.dataset.sourceRole = source.sourceRole;
  return label;
}

function button(label, action, className) {
  const control = node('button', label, className);
  control.type = 'button';
  control.addEventListener('click', action);
  return control;
}

function field(tag, label, maxLength) {
  const wrapper = node('label');
  const control = node(tag);
  if (maxLength) control.maxLength = maxLength;
  wrapper.append(node('span', label), control);
  return { wrapper, control };
}

function anchor(text, url) {
  const link = node('a', text);
  link.href = url;
  return link;
}

export function renderDemoWorkspace(root, workspace, lease, ai) {
  const heading = node('h1', 'Coastal journeys');
  const intro = node('p', 'Find evidence for a weekend trip. Open the original before you add a choice to your preparation.', 'intro');
  const layout = node('div', undefined, 'workspace-grid');
  const library = node('section', undefined, 'library');
  const side = node('aside', undefined, 'side');
  const preparation = node('section', undefined, 'panel');
  const original = node('section', undefined, 'panel original');
  original.hidden = true;
  const feedback = node('p', undefined, 'feedback muted');
  feedback.setAttribute('role', 'status');
  const searchForm = node('form', undefined, 'search-form');
  const search = field('input', 'Search the collection', 160);
  search.control.type = 'search';
  search.control.value = workspace.query;
  search.control.placeholder = 'Try “dawn at Carmel” or “Maine Coast”';
  const choose = field('select', 'Source type', 0);
  for (const [value, label] of [['all', 'All records'], ['mine', 'Personal samples'], ['reading', 'Reading and references']]) {
    const option = node('option', label);
    option.value = value;
    choose.control.append(option);
  }
  choose.control.value = workspace.scope;
  const submit = node('button', 'Find evidence', 'primary');
  submit.type = 'submit';
  searchForm.append(search.wrapper, choose.wrapper, submit);
  const resultHeading = node('h2');
  const results = node('ul', undefined, 'results');
  const moreRow = node('div');
  const noteForm = node('form', undefined, 'panel note-form');
  noteForm.hidden = true;
  const noteTitle = field('input', 'Note title', 90);
  const noteBody = field('textarea', 'Note text', 1500);
  noteTitle.control.required = true;
  noteBody.control.required = true;
  const saveNote = node('button', 'Save note', 'primary');
  saveNote.type = 'submit';
  noteForm.append(node('h2', 'Write a temporary note'), noteTitle.wrapper, noteBody.wrapper, saveNote);
  const showNote = button('Add a note', () => {
    if (!lease.canMutate()) return;
    noteForm.hidden = !noteForm.hidden;
    if (!noteForm.hidden) noteTitle.control.focus();
  });
  let request = 0;
  let visible = 18;
  let asking = false;

  function updateSearch(query = search.control.value) {
    if (!lease.canMutate()) return;
    search.control.value = query;
    workspace.search(query.trim(), choose.control.value);
    visible = 18;
    renderResults();
  }

  function renderResults() {
    const found = workspace.results();
    resultHeading.textContent = `${found.length} ${workspace.query ? 'matches' : 'records'}`;
    results.replaceChildren();
    if (!found.length) results.append(node('li', 'No matching evidence. Try a place or words from the source.', 'empty'));
    for (const source of found.slice(0, visible)) {
      const card = node('li', undefined, 'source-card');
      card.dataset.sourceId = source.id;
      const meta = sourceLabel(source);
      const actions = node('div', undefined, 'actions');
      actions.append(button('Open original', () => void open(source.id)));
      card.append(meta, node('h3', source.title), node('p', workspace.excerpt(source)), actions);
      results.append(card);
    }
    moreRow.replaceChildren();
    if (found.length > visible) {
      moreRow.append(button('Show more results', () => {
        if (!lease.canMutate()) return;
        visible += 18;
        renderResults();
      }));
    }
  }

  function renderPreparation() {
    preparation.replaceChildren(node('h2', 'Carmel this weekend'));
    preparation.setAttribute('aria-label', 'Preparation');
    for (const entry of workspace.preparation) {
      const item = workspace.source(entry.sourceId);
      const revised = workspace.excerpt(item);
      const card = node('section', undefined, 'choice');
      card.dataset.preparationSource = item.id;
      card.append(node('h3', entry.title), node('p', entry.reviewed));
      if (revised !== entry.reviewed) {
        card.append(node('p', 'Needs review', 'review-label'), node('p', revised, 'correction-text'));
        card.append(button('Review & update', () => {
          if (workspace.review(item.id)) renderPreparation();
        }, 'primary'));
      }
      card.append(button('View original', () => void open(item.id)));
      preparation.append(card);
    }
  }

  function questionForm(source, text, target) {
    const form = node('form', undefined, 'question-form');
    const question = field('input', 'Ask about this original (English)', 240);
    question.control.required = true;
    const ask = node('button', 'Ask on this device');
    ask.type = 'submit';
    const status = node('p', undefined, 'muted');
    status.setAttribute('role', 'status');
    const answer = node('section', undefined, 'device-answer');
    answer.hidden = true;
    answer.setAttribute('aria-live', 'polite');
    form.append(question.wrapper, ask, status, answer);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!lease.canMutate() || workspace.correction(source.id) || !question.control.value.trim() || asking) return;
      asking = true;
      ask.disabled = true;
      answer.replaceChildren();
      answer.hidden = true;
      status.textContent = 'Asking the on-device model…';
      try {
        const result = await runDemoQuestion({
          lease, source: { id: source.id, text, role: source.sourceRole }, question: question.control.value.trim(),
          signal: ai.signal, run: ai.run,
          isCurrent: () => target === request && !workspace.correction(source.id),
        });
        if (!status.isConnected || !lease.canMutate() || ai.signal.aborted || !result) return;
        if (result.status === 'source_changed') {
          status.textContent = 'The source changed. Reopen it before asking again.';
        } else if (result.status === 'answered') {
          status.textContent = '';
          answer.replaceChildren(node('h3', 'On-device answer'),
            ...result.lines.map((line) => node('p', line)),
            button('View answer’s original', () => void open(result.sourceId)));
          answer.hidden = false;
        } else {
          status.textContent = result.reason === 'readiness'
            ? 'The model is not ready. Search and originals still work. Prepare the model before your next session.'
            : 'No on-device answer is available. Use the saved original to check this source.';
        }
      } finally {
        asking = false;
        ask.disabled = false;
      }
    });
    return form;
  }

  async function open(id) {
    if (!lease.canMutate()) return;
    const target = ++request;
    const source = workspace.source(id);
    original.hidden = false;
    original.replaceChildren(node('h2', 'Original'), node('p', 'Opening the saved source…'));
    const focusWhileOpening = document.activeElement;
    try {
      const isImage = source.sourceRole === 'publicReference';
      let text = source.originalText;
      if (!isImage && !text) {
        const response = await fetch(source.originalPath);
        if (!response.ok) throw new Error('Original unavailable');
        text = await response.text();
      }
      if (target !== request || !await lease.confirm() || target !== request || !lease.canMutate()) return;
      const title = node('h2', source.title);
      title.tabIndex = -1;
      original.replaceChildren(title, sourceLabel(source));
      original.dataset.sourceId = source.id;
      if (isImage) {
        const image = node('img');
        image.src = source.originalPath;
        image.alt = source.title;
        original.append(image, node('p', source.excerpt, 'muted'), anchor('Museum source', source.sourceUrl),
          document.createTextNode(' · '), anchor('CC0 1.0', source.licenseUrl));
      } else {
        original.append(node('p', text, 'original-text'));
      }
      if (source.originalPath) {
        original.append(node('p', undefined, 'muted'));
        original.lastElementChild.append(anchor('Open saved file', source.originalPath));
      }
      const correction = workspace.correction(source.id);
      if (correction) {
        original.append(node('p', 'Your correction', 'review-label'), node('p', correction.text));
      }
      const correct = field('textarea', 'Correction', 1500);
      correct.control.value = workspace.excerpt(source);
      const edit = node('form', undefined, 'correct-form');
      edit.hidden = true;
      const save = node('button', 'Save correction', 'primary');
      save.type = 'submit';
      edit.append(correct.wrapper, save);
      edit.addEventListener('submit', (event) => {
        event.preventDefault();
        if (!workspace.correct(source.id, correct.control.value)) return;
        feedback.textContent = 'Correction saved. Original kept.';
        renderPreparation();
        renderResults();
        void open(source.id);
      });
      const actions = node('div', undefined, 'actions');
      const prepared = workspace.preparation.some((entry) => entry.sourceId === source.id);
      const add = button(prepared ? 'In preparation' : 'Add to preparation', () => {
        if (workspace.prepare(source.id)) {
          add.textContent = 'In preparation';
          add.disabled = true;
          if (!correction) correctButton.classList.add('primary');
          feedback.textContent = 'Added to preparation.';
          renderPreparation();
        }
      }, prepared ? undefined : 'primary');
      add.disabled = prepared;
      const correctButton = button('Correct', () => {
        if (!lease.canMutate()) return;
        edit.hidden = !edit.hidden;
        if (!edit.hidden) correct.control.focus();
      }, prepared && !correction ? 'primary' : undefined);
      actions.append(add, correctButton, button('Back to search', () => search.control.focus()));
      original.append(actions, edit);
      if (correction) {
        original.append(node('p', 'This record has a correction. Compare your correction with the saved original.', 'muted'));
      } else if (!isImage && ai?.run && text?.length <= 2_000) {
        original.append(questionForm(source, text, target));
      }
      if (document.activeElement === focusWhileOpening) {
        title.focus({ preventScroll: true });
        title.scrollIntoView({ block: 'center' });
      }
    } catch {
      if (target === request && lease.canMutate()) original.replaceChildren(node('h2', 'Original'), node('p', 'The saved original is unavailable.'));
    }
  }

  searchForm.addEventListener('submit', (event) => { event.preventDefault(); updateSearch(); });
  choose.control.addEventListener('change', () => updateSearch());
  noteForm.addEventListener('submit', (event) => {
    event.preventDefault();
    if (!workspace.addNote(noteTitle.control.value, noteBody.control.value)) return;
    choose.control.value = 'mine';
    updateSearch(noteTitle.control.value);
    noteForm.reset();
    noteForm.hidden = true;
  });

  const examples = node('div', undefined, 'actions examples');
  examples.append(button('Dawn at Carmel', () => updateSearch('dawn at Carmel')),
    button('Maine Coast', () => updateSearch('Maine Coast')));
  library.append(searchForm, examples, showNote, noteForm, feedback, resultHeading, results, moreRow);
  side.append(preparation, original);
  layout.append(library, side);
  root.replaceChildren(heading, intro, layout);
  renderResults();
  renderPreparation();
}
