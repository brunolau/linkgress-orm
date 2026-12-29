import type { KeptStatement } from './statement-cache';

/** A part of a statement whose build leaves something for the reading of its rows: a collection, a union's leg. @internal */
export interface ShapedCollection {
  /** What the build left. @internal */
  _readPlan(): unknown;
  /**
   * Takes what the build of a query with the same shape left.
   * @param substitutes What read the items of the kept query → what reads those of this one, where they are not the same.
   * @internal
   */
  _adoptReadPlan(plan: unknown, substitutes?: ReadonlyMap<unknown, unknown>): void;
}

const NO_ATOMS: readonly unknown[] = [];

/**
 * A stretch of atoms the shapes of kept statements have in common, the statements that end with it, and the
 * stretches others go on with. The shapes of a table's statements are one tree of them. @internal
 */
export class ShapeNode {
  /** The stretches that follow this one, by their first atom. */
  next: Map<unknown, ShapeNode> | undefined = undefined;
  /** The statements whose shape ends here: more than one when their values were not alike, see `KeptStatement.equal`. */
  statements: KeptStatement[] | undefined = undefined;

  constructor(public atoms: readonly unknown[] = NO_ATOMS, private parent?: ShapeNode) {}

  /** The stretch `atoms`, following this one. */
  follow(atoms: readonly unknown[]): ShapeNode {
    const node = new ShapeNode(atoms, this);
    this.next ??= new Map();
    this.next.set(atoms[0], node);

    return node;
  }

  /**
   * Makes the first `at` atoms a stretch of their own. This one keeps the rest, and everything that follows it: a
   * walk that stands in it goes on as if nothing had happened.
   */
  splitBefore(at: number): ShapeNode {
    const head = new ShapeNode(this.atoms.slice(0, at), this.parent);
    this.parent!.next!.set(head.atoms[0], head);
    this.atoms = this.atoms.slice(at);
    this.parent = head;
    head.next = new Map([[this.atoms[0], this]]);

    return head;
  }
}

/**
 * What a query renders, said in one pass — everything but the values it binds.
 *
 * Two queries whose shapes are equal render the same SQL. Every node of a query writes itself (`writeShape`, next to
 * its `buildSql`): the strings, numbers, schemas and classes its SQL depends on as `atoms`, compared by identity (a
 * string by its text), and the values it binds as `values`, in the form PostgreSQL gets them. A node that cannot say
 * what it renders refuses ({@link refuse}), and the query is then built as always.
 *
 * The atoms are compared with those of the statements kept so far as they come: a shape that is known writes nothing
 * down. @internal
 */
export class StatementShape {
  /** The values the statement binds, in the order they were written. */
  readonly values: unknown[] = [];
  /** The parts whose build leaves something for the reading of the rows. */
  readonly collections: ShapedCollection[] = [];
  /** How the items of its collections are read: the read mappers of their expressions, and their constants. */
  readonly readers: unknown[] = [];
  /** @see ShapedCollection._adoptReadPlan */
  substitutes: ReadonlyMap<unknown, unknown> | undefined = undefined;
  /** Whether a constant of the projection being written is cast to its type (a subquery's is). */
  typedConstants = false;
  /** Whether a CTE it writes changes data. */
  dataModifying = false;
  /** Why this query's SQL is not kept. */
  refusal: string | undefined = undefined;

  /** The atoms of {@link branch}, and where the walk stands in them. */
  private stretch: readonly unknown[];
  private at = 0;
  /** The atoms since no kept shape goes on like this one. */
  private written: unknown[] | undefined = undefined;
  /** Where that was. */
  private leftStretch: readonly unknown[] = NO_ATOMS;
  private leftAt = 0;

  private readonly chains: unknown[] = [];
  private lastChain: unknown = undefined;
  private lastChainIndex = -1;
  private highestChain = 0;
  /** Inside how many collections the node being written stands. */
  private nesting = 0;
  /** Objects whose identity matters, numbered as they come. */
  private objects: Map<object, number> | undefined = undefined;
  /** Whether what the build finds by identity (a grouping key inside an expression) can stand in what is written now. */
  private matching = false;
  /** @see key */
  private keys: Set<unknown> | undefined = undefined;
  /** What an aggregate of a grouped query aggregates. */
  private aggregateArgument: ((aggregate: any) => unknown) | undefined = undefined;
  /** Whether the values written now are bound: a part that is read for its columns only binds nothing. */
  private binding = true;

  /**
   * @param branch Where the shapes this one may be equal to begin.
   * @param verifying Whether what is taken for granted is checked, see `StatementCache.setVerifying`.
   */
  constructor(private branch: ShapeNode, private readonly verifying: boolean = false) {
    this.stretch = branch.atoms;
  }

  /** The statements kept for this very shape. */
  get kept(): readonly KeptStatement[] | undefined {
    return this.written === undefined && this.at === this.stretch.length ? this.branch.statements : undefined;
  }

  /** How many atoms it takes to keep this shape next to those kept so far. */
  get length(): number {
    return this.written?.length ?? 0;
  }

  /**
   * Where a statement of this shape is kept — `undefined` when a statement kept while this shape was being written has
   * changed the place it left the tree at.
   */
  place(): ShapeNode | undefined {
    const { branch, written } = this;
    const at = written === undefined ? this.at : this.leftAt;

    if (branch.atoms !== (written === undefined ? this.stretch : this.leftStretch)) {
      return undefined;
    }

    const end = at < branch.atoms.length ? branch.splitBefore(at) : branch;

    if (written === undefined) {
      return end;
    }

    return end.next?.has(written[0]) === true ? undefined : end.follow(written);
  }

  /** Something the SQL depends on, compared by identity (a string by its text). */
  atom(value: unknown): void {
    const at = this.at;

    if (at < this.stretch.length && this.stretch[at] === value) {
      this.at = at + 1;
    } else {
      this.turn(value);
    }
  }

  /** The walk has come to the end of a stretch, or to an atom none of the kept shapes has here. */
  private turn(value: unknown): void {
    if (this.written !== undefined) {
      this.written.push(value);
      return;
    }

    if (this.at === this.stretch.length) {
      const next = this.branch.next?.get(value);

      if (next !== undefined) {
        this.branch = next;
        this.stretch = next.atoms;
        this.at = 1;
        return;
      }
    }

    this.leftStretch = this.stretch;
    this.leftAt = this.at;
    this.written = [value];
    this.stretch = NO_ATOMS;
    this.at = 0;
  }

  /** A list of strings, with its length: `['a', 'b']` and `['a'], ['b']` are not the same. */
  names(list: readonly unknown[] | undefined): void {
    if (list === undefined || list === null) {
      this.atom(-1);
      return;
    }

    this.atom(list.length);

    for (let i = 0; i < list.length; i++) {
      this.atom(list[i]);
    }
  }

  /** The texts of an expression between its values. Those of a template literal are the same array in every call. */
  texts(parts: readonly string[]): void {
    if ((parts as Partial<TemplateStringsArray>).raw !== undefined) {
      this.atom(parts);
    } else {
      this.names(parts);
    }
  }

  /** A value the statement binds as a parameter, as the driver gets it. */
  bound(driverValue: unknown): void {
    this.atom(driverValue === null ? 0 : driverValue === undefined ? 1 : 2);

    if (this.binding) {
      this.values.push(driverValue);
    }
  }

  /** Writes a part that is read for its columns only — its values are not bound. */
  unbound(write: () => void): void {
    const binding = this.binding;
    this.binding = false;
    write();
    this.binding = binding;
  }

  /** Which object this is, the same number for the same object: `true` the first time it comes. */
  first(object: object): boolean {
    this.objects ??= new Map();
    let index = this.objects.get(object);
    const isNew = index === undefined;

    if (index === undefined) {
      index = this.objects.size;
      this.objects.set(object, index);
    }

    this.atom(index);

    return isNew;
  }

  /** Which object this is, or -1 for one that has not come as {@link first}. */
  known(object: object | undefined): void {
    this.atom(object === undefined ? -1 : this.objects?.get(object) ?? -1);
  }

  /** Writes the parts of a grouped query, whose build finds the keys and the aggregates an expression holds by identity. */
  grouped(aggregateArgument: (aggregate: any) => unknown, write: () => void): void {
    const { matching, aggregateArgument: outer } = this;
    this.matching = true;
    this.aggregateArgument = aggregateArgument;
    write();
    this.matching = matching;
    this.aggregateArgument = outer;
  }

  /**
   * A key of a grouped query, written before everything that can read it. The statement computes it once: where it
   * comes again, which one it is says it all, and binds nothing.
   */
  key(value: any): void {
    if (value !== null && typeof value === 'object') {
      this.first(value);
    }

    this.operand(value);
    this.keys ??= new Set();
    this.keys.add(value);
  }

  /** An aggregate of a grouped query: its function, and what it aggregates. */
  private aggregate(ref: any): void {
    this.atom('§aggregate');
    this.atom(ref.__aggregateType);

    if (ref.__aggregateSelector === undefined) {
      return;
    }

    if (this.aggregateArgument === undefined) {
      this.refuse('an aggregate outside its grouped query');
      return;
    }

    this.operand(this.aggregateArgument(ref));
  }

  /** A column or an expression. */
  operand(value: any): void {
    if (value === null || typeof value !== 'object') {
      this.refuse(`${value === null ? 'null' : typeof value} where a column or an expression stands`);
    } else if (typeof value.writeShape === 'function') {
      this.node(value);
    } else if ('__dbColumnName' in value) {
      this.ref(value);
    } else {
      this.refuse('an object where a column or an expression stands');
    }
  }

  /**
   * How a value is read back. The SQL does not depend on it, and the statement's own row is read by the selection of
   * the query that runs — only the items of a collection are read by what its build left.
   */
  mapper(mapper: any): void {
    if (this.nesting === 0) {
      return;
    }

    const type = typeof mapper?.getType === 'function' ? mapper.getType() : mapper;
    const reads = typeof type?.fromDriver === 'function';
    this.atom(reads);

    if (reads) {
      this.readers.push(type);
    }
  }

  /** A constant of a projection: the statement binds it, and the items of a collection are read with it. */
  constant(value: unknown): void {
    if (this.nesting > 0) {
      this.readers.push(value);
    }
  }

  /** What a part of the statement leaves for the reading of its rows is kept with the statement. */
  reads(part: ShapedCollection): void {
    this.collections.push(part);
  }

  /** Writes a collection: what it leaves for the reading of its items is kept with the statement. */
  collection(collection: ShapedCollection, write: () => void): void {
    this.collections.push(collection);
    this.nesting++;
    write();
    this.nesting--;
  }

  /** Which query a column belongs to: queries are numbered as they come, so an equal query of a later call is equal. */
  chain(id: unknown): void {
    if (id === undefined || id === null) {
      this.atom(-1);
      return;
    }

    if (id !== this.lastChain) {
      this.lastChainIndex = this.chainIndex(id);
      this.lastChain = id;
    }

    this.atom(this.lastChainIndex);
  }

  private chainIndex(id: unknown): number {
    const chains = this.chains;
    const counted = typeof id === 'number';

    // Ids are counted up: one above all that came is new
    if (!counted || id <= this.highestChain) {
      for (let i = chains.length - 1; i >= 0; i--) {
        if (chains[i] === id) {
          return i;
        }
      }
    }

    if (counted && id > this.highestChain) {
      this.highestChain = id;
    }

    chains.push(id);

    return chains.length - 1;
  }

  /** A column. */
  ref(ref: any): void {
    if (this.matching) {
      this.known(ref);
    }

    const column = ref.__column;

    if (
      column !== undefined && column.__fieldName === ref.__fieldName && column.__tableAlias === ref.__tableAlias
      && column.__sqlType === ref.__sqlType && column.__navigationAliases === ref.__navigationAliases
    ) {
      if (this.verifying && !isColumnOf(column, ref)) {
        throw new Error(`StatementCache: "${ref.__tableAlias}"."${ref.__dbColumnName}" is not the column it says it is`);
      }

      this.atom(column);
      this.chain(ref.__chainId);
      return;
    }

    if (ref.__isAggregate === true) {
      this.aggregate(ref);
      return;
    }

    this.atom(ref.__dbColumnName);
    this.atom(ref.__tableAlias);
    this.atom(ref.__fieldName);
    this.atom(ref.__sqlType);
    this.atom(ref.__sourceTable);
    this.chain(ref.__chainId);

    const navigationAliases = ref.__navigationAliases;

    if (Array.isArray(navigationAliases)) {
      this.names(navigationAliases);
    } else {
      this.atom(navigationAliases);
    }

    const joinPath = ref.__joinPath;

    if (Array.isArray(joinPath)) {
      this.path(joinPath);
    } else {
      this.atom(joinPath);
    }

    if (ref.__cteKind !== undefined || ref.__isAggregate !== undefined || ref.__isAggregationArray !== undefined || ref.__isLiteral !== undefined) {
      this.names([ref.__cteKind, ref.__isAggregate, ref.__isAggregationArray, ref.__isLiteral, ref.__jsonList, ref.__tableColumn, ref.__manualJoin, ref.__setColumn]);
    }
  }

  /** The joins of a navigation. */
  path(path: readonly any[]): void {
    this.atom(path.length);

    for (let i = 0; i < path.length; i++) {
      const step = path[i];
      this.atom(step.alias);
      this.atom(step.targetTable);
      this.atom(step.targetSchema);
      this.atom(step.isMandatory);
      this.atom(step.sourceAlias);
      this.names(step.foreignKeys);
      this.names(step.matches);
    }
  }

  /** A node of the query: it writes itself, or the query is not kept. */
  node(node: any): void {
    if (this.refusal !== undefined) {
      return;
    }

    if (typeof node.writeShape === 'function') {
      if (this.matching) {
        this.known(node);

        if (this.keys?.has(node) === true) {
          return;
        }
      }

      node.writeShape(this);
    } else {
      this.refuse(`${node?.constructor?.name ?? typeof node} has no shape`);
    }
  }

  refuse(why: string): void {
    this.refusal ??= why;
  }
}

/** Whether a reference says the same as the column it names (`__column`), but for the query it belongs to. */
const isColumnOf = (column: any, ref: any): boolean => {
  for (const key in ref) {
    if (key !== '__column' && key !== '__chainId' && column[key] !== ref[key]) {
      return false;
    }
  }

  return true;
};

/** The nested paths of a statement without any. @internal */
export const NO_NESTED_PATHS: Set<string> = new Set();

/** `evaluate` run once, when it is first read. @internal */
export const once = <T>(evaluate: () => T): (() => T) => {
  let value: T;
  let evaluated = false;

  return () => {
    if (!evaluated) {
      value = evaluate();
      evaluated = true;
    }

    return value;
  };
};

/**
 * The evaluated selection of a nested query, shared by its shape, its scalar read and the next build of its SQL: a
 * selection is rendered once, the build after that evaluates it again. @internal
 */
export class SharedSelection<T> {
  private value: T | undefined;
  private spent = true;

  constructor(private readonly evaluate: () => T) {}

  /** The selection the next build renders. */
  read(): T {
    if (this.spent) {
      this.value = this.evaluate();
      this.spent = false;
    }

    return this.value as T;
  }

  /** The selection, to render it. */
  take(): T {
    const value = this.read();
    this.spent = true;

    return value;
  }

  /** The selection as it was evaluated last, for what only asks about it. */
  peek(): T {
    return this.value === undefined ? this.read() : this.value;
  }
}
