// Accessibility snapshot: compact role/name text with @refs bound to backend DOM nodes.

export interface AXRelated { backendDOMNodeId?: number; idref?: string; text?: string }
export interface AXValue { type: string; value?: unknown; relatedNodes?: AXRelated[]; sources?: { type: string; attribute?: string; superseded?: boolean; value?: AXValue; attributeValue?: AXValue; nativeSourceValue?: AXValue }[] }
export interface AXNode {
  nodeId: string;
  ignored: boolean;
  role?: AXValue;
  name?: AXValue;
  value?: AXValue;
  description?: AXValue;
  properties?: { name: string; value: AXValue }[];
  parentId?: string;
  childIds?: string[];
  backendDOMNodeId?: number;
  frameId?: string;
}

export interface RefTarget {
  backendNodeId: number;
  sessionId?: string; // OOPIF session, when the node lives in an out-of-process frame
  frameId?: string;
  /** For OOPIF nodes: the owner <iframe> in the main document (coordinate offset). */
  ownerBackendNodeId?: number;
  role: string;
  name: string;
  /** Which snapshot (or list of matches) showed this role and name; the refs of one share it. */
  seen?: number;
}

const INTERACTIVE = new Set([
  'button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio', 'combobox', 'listbox', 'option', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'tab', 'switch', 'slider', 'spinbutton', 'treeitem', 'Iframe', 'iframe', 'textarea', 'ComboBoxGrouping', 'columnheader',
  'cell', 'gridcell', 'row', 'disclosuretriangle', 'MenuListPopup', 'PopUpButton', 'video', 'audio',
  'Date', 'InputTime', 'DateTime', 'ColorWell',
]);
const SKIP_ROLES = new Set(['InlineTextBox', 'LineBreak', 'none', 'presentation', 'ListMarker']);
const CONTAINER_ROLES = new Set(['generic', 'GenericContainer', 'div', 'Section', 'group', 'paragraph', 'Pre', 'LayoutTable', 'LayoutTableRow', 'LayoutTableCell']);

export interface FrameTree {
  /** AX nodes of one document */
  nodes: AXNode[];
  sessionId?: string;
  frameId?: string;
  ownerBackendNodeId?: number;
}

/** Key of a child frame document in SnapshotInput.children: its owner <iframe>'s backend node
 *  id, with the session of the document that holds the owner (ids repeat across processes). */
export function frameKey(sessionId: string | undefined, backendNodeId: number) {
  return `${sessionId ?? ''}#${backendNodeId}`;
}

export interface SnapshotInput {
  main: FrameTree;
  /** child frame documents (frameKey of their owner <iframe>), nested frames included */
  children: Map<string, FrameTree>;
  /** backendNodeIds visible in the viewport (main document); undefined = no filtering */
  visible?: Set<number>;
  /** backendNodeIds with a box wholly outside the viewport: only these make the "more content"
   *  line, not nodes without a box (an <option>, a <br>); undefined = not known, any does */
  outside?: Set<number>;
  /** The ref number for a node, by a key stable across snapshots (session and backend node id),
   *  so an element keeps its ref while the page stays. */
  nextRef: (key: string) => number;
  /** The page's URL: links to it are printed short (path, or just the #fragment). */
  pageUrl?: string;
  /** Only this node's subtree (with any frames in it). */
  root?: { backendNodeId: number; sessionId?: string };
  maxLines?: number;
  /** backendNodeIds whose subtrees are hidden from the agent (the Overtake overlay). */
  exclude?: Set<number>;
  /** backendNodeIds of draggable="true" elements: given refs and marked [draggable]. */
  draggable?: Set<number>;
}

export interface SnapshotOutput {
  text: string;
  /** False when `root` was given but is not in the tree. */
  rootFound: boolean;
  refs: Map<number, RefTarget>;
  truncated: boolean;
  omittedBelow: boolean;
}

/** A link target as printed: relative to the page when it can be (same origin: path; same page:
 *  the #fragment), nothing for a bare "#" link to the page itself. */
export function shortHref(href: string, pageUrl?: string): string {
  if (!pageUrl) return href.slice(0, 120);
  try {
    const u = new URL(href), p = new URL(pageUrl);
    if (u.origin !== p.origin) return href.slice(0, 120);
    if (u.pathname === p.pathname && u.search === p.search) return u.hash.length > 1 ? u.hash.slice(0, 120) : '';
    return (u.pathname + u.search + u.hash).slice(0, 120);
  } catch {
    return href.slice(0, 120);
  }
}

function str(v?: AXValue): string {
  if (!v || v.value === undefined || v.value === null) return '';
  return String(v.value).replace(/\s+/g, ' ').trim();
}

/** A node's name as snapshots keep it; '' when it has none or is hidden. */
export const axName = (n?: AXNode) => (n && !n.ignored ? str(n.name) : '');

/** The words of a name that can tell one item from another. Numbers that change by themselves
 *  are left out: clock times, decimals, percentages, a number with a unit ("12s") and counts
 *  ("(3)", "3 comments"). "Row 2" and "Order 1001" keep theirs. */
function itemWords(name: string): Set<string> {
  const s = name.toLowerCase();
  const out = new Set<string>();
  for (const m of s.matchAll(/[\p{L}\p{M}\p{N}]+(?:[.,:]\p{N}+\p{L}*)*/gu)) {
    const after = s.slice(m.index + m[0].length);
    if (/^\d+$/.test(m[0]) ? /^(\s*%|\s+\p{L}|[)\]])/u.test(after) : /^(\d+([.,]\d+|(:\d\d)+)?|\d{1,3}((,\d{2,3})+(\.\d+)?|(\.\d{3})+(,\d+)?))(ms|s|sec|m|min|h|hr|d|w|mo|y|k)?$/.test(m[0])) continue;
    out.add(m[0]);
  }
  return out;
}

const holdsAll = (a: Set<string>, b: Set<string>) => [...b].every((w) => a.has(w));
/** One name only adds words to the other ("Save", "Save changes"), or has the same ones. */
const sameWords = (a: Set<string>, b: Set<string>) => holdsAll(a, b) || holdsAll(b, a);
/** Names in an ambiguity error are cut to this. */
const LISTED_NAME = 60;

/** Whether an element named `was` when the agent saw it, and `now` at present, shows another item
 *  of a list: virtual lists, and lists redrawn by index, keep the elements and change what they
 *  show. A changed name alone does not say so (Play/Pause, Save/Saving, a counter), so this asks
 *  for proof from the other refs of its role seen at the same time (`others`, nearest first;
 *  `read` gives the present name of one, '' when it is gone). `kept` is what the two names share
 *  ("Delete" of "Delete A" and "Delete B"), and only others with those words count:
 *  - the name it has now belonged to another element, which lost it (a row was removed, added or
 *    sorted), or
 *  - at least two others, and half of the nearest ones, turned into other items as well (a list
 *    was scrolled). When the two names share no word, any control of the role counts as an other,
 *    and several can have been toggled one by one (Mute, Play): then it takes all of the nearest
 *    ones, and at least four.
 *  In doubt the answer is no. */
export async function showsAnotherItem<T extends { name: string }>(was: string, now: string, others: T[], read: (o: T) => Promise<string>): Promise<boolean> {
  const cut = (n: string) => (was.length === LISTED_NAME ? n.slice(0, LISTED_NAME) : n);
  now = cut(now);
  const before = itemWords(was), after = itemWords(now);
  if (!was || !now || was === now || sameWords(before, after)) return false;
  const kept = new Set([...before].filter((w) => after.has(w)));
  const alike = others.filter((o) => o.name !== was && holdsAll(itemWords(o.name), kept));
  const had = alike.filter((o) => o.name === now).slice(0, 3);
  const near = alike.slice(0, 6);
  const names = new Map(await Promise.all([...new Set([...had, ...near])].map(async (o) => [o, cut(await read(o))] as const)));
  // A name several elements had ("Follow") is a state, not an item. Two elements that only traded
  // names can be states as well (one panel opens and the other closes: "Show details", "Hide
  // details"), unless there is a third name of the kind ("Delete A", "Delete B", "Delete C").
  const items = kept.size > 0 && alike.some((o) => o.name !== now);
  const lost = (n: string) => n !== now && (n === was ? items : !!n || kept.size > 0);
  if (had.length && !others.some((o) => o.name === was) && had.every((o) => lost(names.get(o)!))) return true;
  if (!kept.size && !/\p{L}/u.test(was)) return false; // bare numbers can be counters
  const shown = near.filter((o) => names.get(o));
  const changed = shown.filter((o) => {
    const words = itemWords(names.get(o)!);
    return names.get(o) !== now && !sameWords(itemWords(o.name), words) && holdsAll(words, kept);
  });
  return kept.size ? changed.length >= 2 && changed.length * 2 >= shown.length : changed.length >= 4 && changed.length === shown.length;
}

const FIELD_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton', 'slider', 'listbox', 'textarea']);
/** Roles whose accessible name from their content is the label a person reads. */
const CONTENT_NAMED = new Set(['button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'tab', 'option', 'treeitem', 'heading', 'checkbox', 'radio', 'switch']);
const UNINFORMATIVE = new Set(['', 'none', 'presentation', 'generic', 'genericcontainer', 'div', 'section']);

/** The source the accessible name comes from: the first one in use that gave a value. */
const nameSource = (n: AXNode) => (n.name?.sources ?? []).find((s) => !s.superseded && s.value?.value);
/** In an editable region (a contenteditable, or a designMode document): the AX node says so. */
const isEditable = (n: AXNode) => (n.properties ?? []).some((p) => p.name === 'editable');

/** What must be looked up in the DOM before a match's name may be shown: whether what is inside
 *  it holds a field (a name from its content), or what its label or labelling elements hold
 *  (the backend node ids to read; null when the name is not from related elements, or they
 *  are not given). */
export function nameChecks(n: AXNode): { content: boolean; related: number[] | null } {
  const src = nameSource(n);
  // The labelling elements: a native label (nativeSourceValue) or aria-labelledby (attributeValue).
  const ids = src?.type === 'relatedElement' ? [src.value, src.nativeSourceValue, src.attributeValue].flatMap((v) => v?.relatedNodes ?? []).map((r) => r.backendDOMNodeId) : [];
  return {
    content: src?.type === 'contents' && CONTENT_NAMED.has(str(n.role).toLowerCase()),
    related: ids.length && ids.every((i) => typeof i === 'number') ? (ids as number[]) : null,
  };
}

export interface DomNode { backendNodeId?: number; shadowRootType?: string; nodeName?: string; attributes?: string[]; childNodeCount?: number; children?: DomNode[]; shadowRoots?: DomNode[]; contentDocument?: DomNode; templateContent?: DomNode }

/** Whether an element (a DOM.describeNode tree with depth and pierce, shadow roots included) is,
 *  or holds, a form field or an editable element, other than `except` itself (a field's own
 *  wrapping label): true when it does, and also when that cannot be ruled out (the tree is cut
 *  short, a frame, or a slot, whose slotted nodes do not show under it). */
export function holdsField(root: DomNode, maxNodes = 400, except?: number): boolean {
  let seen = 0;
  const walk = (n: DomNode): boolean => {
    if (++seen > maxNodes) return true;
    const name = (n.nodeName || '').toLowerCase();
    const self = except !== undefined && n.backendNodeId === except;
    // aria-owns moves other nodes (a field, an editor) under this one in the accessibility tree.
    if ((n.attributes ?? []).some((x, i) => i % 2 === 0 && x.toLowerCase() === 'aria-owns')) return true;
    if (!self && ['input', 'textarea', 'select', 'iframe', 'frame', 'object', 'embed', 'slot'].includes(name)) return true;
    const a = n.attributes ?? [];
    for (let i = 0; !self && i + 1 < a.length; i += 2) {
      const k = a[i].toLowerCase();
      if (k === 'contenteditable' && a[i + 1].toLowerCase() !== 'false') return true;
      if (k === 'role' && /^(textbox|searchbox|combobox|spinbutton|slider|listbox)$/i.test(a[i + 1].trim())) return true;
    }
    // Children the tree does not show (cut by depth) are unknown.
    if ((n.childNodeCount ?? 0) > (n.children?.length ?? 0)) return true;
    // A browser's own shadow tree (a <select>'s, say) is not page content.
    const kids = [...(n.children ?? []), ...(n.shadowRoots ?? []).filter((r) => r.shadowRootType !== 'user-agent'), ...(n.contentDocument ? [n.contentDocument] : []), ...(n.templateContent ? [n.templateContent] : [])];
    return kids.some(walk);
  };
  return walk(root);
}

/** Role and name of a match, for an ambiguity error, from its accessibility node. The default
 *  is the role alone; a name is shown only when it is known to carry no field's value or
 *  draft (page content, so also quoted by the caller):
 *  - an aria-label, when the match is not editable (a field's may be shown, never one that holds
 *    its value);
 *  - its content, for a link, button, heading and the like that is not editable and holds no
 *    field (`contentPlain`, from holdsField);
 *  - a label or labelling elements (`labelsPlain`: all were read, are not editable, and hold no field
 *    but the match itself).
 *  A password field, or a match whose value is masked, gets no name, whatever its role or
 *  source: a label can repeat what was typed, and the masked value cannot be compared with it.
 *  Any other source, or any doubt, gives the role alone. The role is validated and the name has
 *  control and bidirectional characters removed. */
export function describeMatch(n: AXNode, tag: string, checks: { contentPlain?: boolean; labelsPlain?: boolean; password?: boolean } = {}): { role: string; name: string } {
  const safeTag = /^[a-z][a-z0-9-]{0,23}$/.test(tag) ? tag : 'element';
  let role = str(n.role).toLowerCase();
  if (UNINFORMATIVE.has(role) || !/^[a-z0-9-]{1,24}$/.test(role)) role = safeTag;
  const src = nameSource(n);
  const field = FIELD_ROLES.has(role) || (['input', 'textarea', 'select'].includes(tag) && !['button', 'checkbox', 'radio', 'switch'].includes(role));
  const editable = isEditable(n);
  let show = false;
  // A password's value is masked in the tree, so a name repeating it cannot be told apart: no
  // name at all for one (by its DOM type, or by a masked value), whatever its role or source.
  const masked = /^[\u2022\u25cf*\u00b7]+$/.test(str(n.value));
  if (src && !n.ignored && !checks.password && !masked) {
    const fromLabel = src.type === 'attribute' && src.attribute === 'aria-label';
    if (field) {
      show = (fromLabel || (src.type === 'relatedElement' && !!checks.labelsPlain)) && !(str(n.value) && str(n.name).includes(str(n.value)));
    }
    else if (!editable) show = fromLabel || (src.type === 'contents' && CONTENT_NAMED.has(role) && !!checks.contentPlain) || (src.type === 'relatedElement' && !!checks.labelsPlain);
  }
  const name = show ? str(n.name).replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, LISTED_NAME) : '';
  return { role, name };
}

/** The visible text under a node, from its StaticText descendants. */
function textOf(n: AXNode, byId: Map<string, AXNode>, depth = 0): string {
  if (depth > 20) return '';
  if (str(n.role) === 'StaticText') return str(n.name);
  return (n.childIds || []).map((id) => byId.get(id)).filter(Boolean).map((k) => textOf(k as AXNode, byId, depth + 1)).filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
}

/** Whether a node has descendants that get their own line with a ref (interactive or draggable). */
function hasInteractive(n: AXNode, byId: Map<string, AXNode>, draggable: Set<number> | undefined, depth = 0): boolean {
  if (depth > 20) return false;
  return (n.childIds || []).some((id) => {
    const k = byId.get(id);
    if (!k) return false;
    if (k.backendDOMNodeId !== undefined && draggable?.has(k.backendDOMNodeId)) return true;
    return (!k.ignored && INTERACTIVE.has(str(k.role))) || hasInteractive(k, byId, draggable, depth + 1);
  });
}

export function buildSnapshot(input: SnapshotInput): SnapshotOutput {
  const refs = new Map<number, RefTarget>();
  const lines: string[] = [];
  const maxLines = input.maxLines ?? 1500;
  let truncated = false;
  let omittedBelow = false;

  const walkTree = (tree: FrameTree, depth: number, filter: Set<number> | undefined, start?: AXNode) => {
    const byId = new Map(tree.nodes.map((n) => [n.nodeId, n]));
    const root = start || tree.nodes.find((n) => !n.parentId) || tree.nodes[0];
    if (!root) return;

    // Visible if this node or any descendant has a visible backend node.
    const visCache = new Map<string, boolean>();
    const visible = (n: AXNode): boolean => {
      if (!filter) return true;
      const c = visCache.get(n.nodeId);
      if (c !== undefined) return c;
      visCache.set(n.nodeId, false);
      let v = n.backendDOMNodeId !== undefined && filter.has(n.backendDOMNodeId);
      if (!v) for (const id of n.childIds || []) {
        const ch = byId.get(id);
        if (ch && visible(ch)) {
          v = true;
          break;
        }
      }
      visCache.set(n.nodeId, v);
      return v;
    };

    // Whether a left-out subtree has a box to scroll to. One with nothing to print yet counts too:
    // a section that fills when it comes into view looks the same as an empty spacer.
    const outside = (n: AXNode): boolean => {
      if (!input.outside) return true;
      const id = n.backendDOMNodeId;
      if (id !== undefined && input.exclude?.has(id)) return false;
      if (id !== undefined && input.outside.has(id)) return true;
      return (n.childIds || []).some((k) => byId.has(k) && outside(byId.get(k)!));
    };

    const visit = (n: AXNode, d: number) => {
      if (lines.length >= maxLines) {
        truncated = true;
        return;
      }
      if (n.backendDOMNodeId !== undefined && input.exclude?.has(n.backendDOMNodeId)) return;
      const role = str(n.role);
      const kids = (n.childIds || []).map((id) => byId.get(id)).filter(Boolean) as AXNode[];
      if (filter && !visible(n)) {
        omittedBelow ||= outside(n);
        return;
      }
      const drag = tree === input.main || !tree.sessionId ? n.backendDOMNodeId !== undefined && !!input.draggable?.has(n.backendDOMNodeId) : false;
      if (!drag && (n.ignored || SKIP_ROLES.has(role))) {
        for (const k of kids) visit(k, d);
        return;
      }
      // A draggable element often has no accessible name of its own: use its text.
      const name = str(n.name) || (drag ? textOf(n, byId).slice(0, 160) : '');
      if (role === 'StaticText') {
        if (name) lines.push(`${'  '.repeat(d)}- text "${name.slice(0, 200)}"`);
        return;
      }
      if (role === 'RootWebArea' || role === 'WebArea') {
        for (const k of kids) visit(k, d);
        return;
      }
      // Collapse anonymous containers.
      if (!drag && CONTAINER_ROLES.has(role) && !name) {
        for (const k of kids) visit(k, d);
        return;
      }
      // Leaf text nodes whose only child is a StaticText with the same name: print once.
      const onlyText = kids.length > 0 && kids.every((k) => str(k.role) === 'StaticText' || k.ignored || str(k.role) === 'InlineTextBox');
      const props: string[] = [];
      for (const p of n.properties || []) {
        const val = p.value?.value;
        if (p.name === 'level') props.push(`level=${val}`);
        else if (['checked', 'pressed', 'expanded', 'selected'].includes(p.name) && val !== undefined && val !== 'false' && val !== false) props.push(`${p.name}${val === true || val === 'true' ? '' : '=' + val}`);
        else if (p.name === 'disabled' && val) props.push('disabled');
        else if (p.name === 'focused' && val) props.push('focused');
        else if (p.name === 'url' && role === 'link' && typeof val === 'string') {
          const h = shortHref(val, input.pageUrl);
          if (h) props.push(`href=${h}`);
        }
      }
      const value = str(n.value);
      let ref = '';
      if (drag) props.push('draggable');
      if (n.backendDOMNodeId !== undefined && (drag || INTERACTIVE.has(role) || (name && ['heading', 'img', 'image'].includes(role)))) {
        const id = input.nextRef(`${tree.sessionId ?? ''}:${n.backendDOMNodeId}`);
        refs.set(id, { backendNodeId: n.backendDOMNodeId, sessionId: tree.sessionId, frameId: tree.frameId, ownerBackendNodeId: tree.ownerBackendNodeId, role, name });
        ref = ` @${id}`;
      }
      const label = role === 'Iframe' ? 'iframe' : !role || n.ignored ? 'generic' : role;
      lines.push(`${'  '.repeat(d)}- ${label}${name ? ` "${name.slice(0, 160)}"` : ''}${ref}${value && value !== name ? ` value="${value.slice(0, 120)}"` : ''}${props.length ? ` [${props.join(', ')}]` : ''}`);
      const sub = n.backendDOMNodeId !== undefined ? input.children.get(frameKey(tree.sessionId, n.backendDOMNodeId)) : undefined;
      if (sub) walkTree(sub, d + 1, undefined);
      // A draggable named from its own text: its text-only subtree would repeat that name.
      if ((onlyText || (drag && !str(n.name))) && name && !hasInteractive(n, byId, input.draggable)) return;
      for (const k of kids) visit(k, d + 1);
    };
    visit(root, depth);
  };

  let rootFound = true;
  if (input.root) {
    // The tree holding the node: same session (or the page's), and that backend node id.
    const r = input.root;
    const trees = [input.main, ...input.children.values()].filter((t) => (t.sessionId ?? undefined) === (r.sessionId ?? undefined));
    let hit: { tree: FrameTree; node: AXNode } | undefined;
    for (const t of trees) {
      const node = t.nodes.find((n) => n.backendDOMNodeId === r.backendNodeId);
      if (node) { hit = { tree: t, node }; break; }
    }
    if (hit) walkTree(hit.tree, 0, undefined, hit.node);
    else rootFound = false;
  } else walkTree(input.main, 0, input.visible);
  if (truncated) lines.push(`[snapshot truncated at ${maxLines} lines; use scope "full_page" with a root ref, or browser_evaluate]`);
  if (omittedBelow && input.visible) lines.push('[more content outside the viewport: scroll, or use scope "full_page"]');
  return { text: lines.join('\n'), refs, truncated, omittedBelow, rootFound };
}
