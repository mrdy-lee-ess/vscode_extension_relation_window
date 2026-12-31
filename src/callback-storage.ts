// Grow in blocks so adding a slot never copies the whole project graph.
// IDs start at one. Zero is the sentinel for a missing link or parent.
const shift = 14, block = 1 << shift, mask = block - 1;
class Rows {
  private pages: Int32Array[] = [];
  private length = 0;
  constructor(private readonly width: number) {}

  add() {
    const row = ++this.length;
    if (!(row & mask) || row === 1) this.pages.push(new Int32Array(block * this.width));
    return row;
  }
  get(row: number, column: number) { return this.pages[row >>> shift][(row & mask) * this.width + column]; }
  set(row: number, column: number, value: number) { this.pages[row >>> shift][(row & mask) * this.width + column] = value; }
  reset() { this.length = 0; this.pages.length = 0; }
}

// Keep 64 inline memberships per list. Wide target lists often have the
// same insertion order across thousands of assignments. Each head owns a
// cursor into an append-only sequence and can only see its accepted prefix.
const inlineCount = 64;
interface Tail {
  ids: number[];
  positions: Map<number, number>;
  forks?: Map<string, Tail>;
}
interface Prefix { first: Set<number>; tail: Tail }
interface Cursor extends Prefix { length: number }

export class CallbackLinks {
  private readonly links = new Rows(2);
  private readonly wide = new Map<number, Cursor>();
  private readonly prefixes = new Map<string, Prefix>();
  private extra = 0;
  constructor(private readonly allowance = Infinity) {}

  private link(id: number) {
    const row = this.links.add();
    this.links.set(row, 0, id);
    return row;
  }

  private promote(head: number) {
    const ids: number[] = [];
    this.each(head, id => ids.push(id));
    // Edges have no target budget and do not need a shared prefix table.
    const key = this.allowance === Infinity ? undefined : ids.join(',');
    let prefix = key === undefined ? undefined : this.prefixes.get(key);
    if (!prefix) {
      if (this.extra === this.allowance) return;
      prefix = { first: new Set(ids), tail: { ids: [], positions: new Map() } };
      if (key !== undefined) this.prefixes.set(key, prefix);
    }
    return { ...prefix, length: 0 };
  }

  private append(head: number, cursor: Cursor, id: number) {
    let { tail, length } = cursor;
    if (cursor.first.has(id) || (tail.positions.get(id) ?? Infinity) < length) return 0;
    if (length < tail.ids.length && tail.ids[length] !== id) {
      // A different order must not leak IDs into a sibling list. Charge
      // the copied entries too, and never publish a partially accepted fork.
      const key = length + ':' + id;
      let fork = tail.forks?.get(key);
      if (!fork) {
        if (this.extra + length + 1 > this.allowance) return;
        const ids = tail.ids.slice(0, length);
        fork = { ids, positions: new Map(ids.map((value, i) => [value, i])) };
        (tail.forks ??= new Map()).set(key, fork);
        this.extra += length;
      }
      cursor.tail = tail = fork;
    }
    if (length === tail.ids.length) {
      if (this.extra === this.allowance) return;
      this.extra++;
      tail.positions.set(id, length);
      tail.ids.push(id);
    }
    cursor.length++;
    return head;
  }

  // Return the new head on success, zero on duplicate, undefined on budget exhaustion.
  add(head: number, id: number): number | undefined {
    if (!head) return -id;
    if (head < 0) {
      if (head === -id) return 0;
      const first = this.link(-head);
      this.links.set(first, 1, this.link(id));
      return first;
    }
    const cursor = this.wide.get(head);
    if (cursor) return this.append(head, cursor, id);
    let last = head, size = 1;
    for (;;) {
      if (this.links.get(last, 0) === id) return 0;
      const next = this.links.get(last, 1);
      if (!next) break;
      last = next;
      size++;
    }
    if (size === inlineCount) {
      const promoted = this.promote(head);
      const added = promoted && this.append(head, promoted, id);
      if (promoted && added) this.wide.set(head, promoted);
      return added;
    }
    this.links.set(last, 1, this.link(id));
    return head;
  }

  cursor(head: number) { return this.wide.get(head); }
  each(head: number, visit: (id: number) => void) {
    if (head < 0) { visit(-head); return; }
    if (!head) return;
    for (let row = head; row; row = this.links.get(row, 1)) visit(this.links.get(row, 0));
    // A visitor can promote or fork this very list during iteration.
    const cursor = this.wide.get(head);
    if (cursor) for (let i = 0; i < cursor.length; i++) visit(cursor.tail.ids[i]);
  }
  clear() { this.wide.clear(); this.prefixes.clear(); this.links.reset(); this.extra = 0; }
}

export class CallbackSlots {
  private readonly rows = new Rows(4);
  add() { return this.rows.add(); }
  parent(id: number) { return this.rows.get(id, 0); }
  setParent(id: number, value: number) { this.rows.set(id, 0, value); }
  used(id: number) { return this.rows.get(id, 1) & 1; }
  markUsed(id: number) { this.rows.set(id, 1, this.rows.get(id, 1) | 1); }
  data(id: number) { return this.rows.get(id, 1) & 2; }
  markData(id: number) { this.rows.set(id, 1, this.rows.get(id, 1) | 2); }
  // Two low bits are flags. The upper bits address a field list, if any.
  fields(id: number) { return this.rows.get(id, 1) >>> 2; }
  setFields(id: number, head: number) { this.rows.set(id, 1, (this.rows.get(id, 1) & 3) | (head << 2)); }
  edges(id: number) { return this.rows.get(id, 2); }
  setEdges(id: number, head: number) { this.rows.set(id, 2, head); }
  targets(id: number) { return this.rows.get(id, 3); }
  setTargets(id: number, head: number) { this.rows.set(id, 3, head); }
}

// Small field tables use insertion-ordered rows [name, value, next, count].
// Only the head stores the count. Wide aggregates switch to a Map so repeated
// lookups stay bounded without allocating a Map for every dereference.
const shortFieldLimit = 16;
export class CallbackFields {
  private readonly rows = new Rows(4);
  private readonly names = new Map<string, number>();
  private readonly wide = new Map<number, Map<number, number>>();
  constructor(private readonly slots: CallbackSlots) {}

  size(owner: number) {
    const head = this.slots.fields(owner);
    return head ? this.rows.get(head, 3) : 0;
  }
  field(owner: number, name: string) {
    let key = this.names.get(name);
    if (!key) this.names.set(name, key = this.names.size + 1);
    return this.insert(owner, key);
  }
  private insert(owner: number, key: number, value = 0, reuse = 0) {
    const head = this.slots.fields(owner);
    const count = head ? this.rows.get(head, 3) : 0;
    if (count > shortFieldLimit) {
      const table = this.wide.get(head)!;
      const found = table.get(key);
      if (found) return found;
      table.set(key, value ||= this.slots.add());
      this.rows.set(head, 3, count + 1);
      return value;
    }
    let last = 0;
    for (let row = head; row; row = this.rows.get(row, 2)) {
      if (this.rows.get(row, 0) === key) return this.rows.get(row, 1);
      last = row;
    }
    value ||= this.slots.add();
    if (count === shortFieldLimit) {
      const table = new Map<number, number>();
      for (let row = head; row; row = this.rows.get(row, 2)) table.set(this.rows.get(row, 0), this.rows.get(row, 1));
      table.set(key, value);
      this.wide.set(head, table);
    } else {
      const row = reuse || this.rows.add();
      this.rows.set(row, 0, key);
      this.rows.set(row, 1, value);
      this.rows.set(row, 2, 0);
      if (last) this.rows.set(last, 2, row);
      else this.slots.setFields(owner, row);
    }
    this.rows.set(this.slots.fields(owner), 3, count + 1);
    return value;
  }
  merge(owner: number, source: number, overlap: (value: number, peer: number) => void) {
    const head = this.slots.fields(source);
    if (!head) return;
    this.slots.setFields(source, 0);
    const table = this.wide.get(head);
    if (table) {
      for (const [key, value] of table) {
        const peer = this.insert(owner, key, value);
        if (value !== peer) overlap(value, peer);
      }
      this.wide.delete(head);
    } else {
      for (let row = head; row;) {
        // Move the row itself when the destination has no matching field.
        const next = this.rows.get(row, 2), value = this.rows.get(row, 1);
        const peer = this.insert(owner, this.rows.get(row, 0), value, row);
        if (value !== peer) overlap(value, peer);
        row = next;
      }
    }
  }
  clear() { this.rows.reset(); this.wide.clear(); this.names.clear(); }
}

// Keep the stack order: visitation order determines which slots get the
// remaining wide-set allowance when the graph reaches the global budget.
export class CallbackStack {
  private pages: Uint32Array[] = [];
  private length = 0;
  private runs = new Map<number, { cursor: Cursor; first: number; end: number }>();
  push(slot: number, target: number, cursor?: Cursor) {
    // Copying a wide value to a consumer emits consecutive pushes. Store
    // the range in the shared tail, retaining ordinary pairs for sparse work.
    if (cursor && cursor.length > 1 && this.length) {
      const i = this.length - 1, page = this.pages[i >>> shift], offset = 2 * (i & mask);
      if (page[offset] === slot) {
        const run = this.runs.get(i);
        if (run && run.end === cursor.length - 1 && run.cursor === cursor) { run.end++; return; }
        if (!run && page[offset + 1] === cursor.tail.ids[cursor.length - 2]) {
          this.runs.set(i, { cursor, first: cursor.length - 2, end: cursor.length });
          return;
        }
      }
    }
    const i = this.length++, page = this.pages[i >>> shift] ??= new Uint32Array(2 * block);
    const offset = 2 * (i & mask);
    page[offset] = slot;
    page[offset + 1] = target;
  }
  pop(visit: (slot: number, target: number) => void) {
    if (!this.length) return false;
    const i = this.length - 1, page = this.pages[i >>> shift], offset = 2 * (i & mask);
    const run = this.runs.get(i);
    const target = run ? run.cursor.tail.ids[--run.end] : page[offset + 1];
    if (!run || run.first === run.end) {
      if (run) this.runs.delete(i);
      this.length--;
    }
    visit(page[offset], target);
    return true;
  }
  clear() { this.runs.clear(); this.pages.length = 0; this.length = 0; }
}
