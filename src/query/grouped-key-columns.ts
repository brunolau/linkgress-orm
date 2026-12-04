/** One grouped query whose SELECT / HAVING is being rendered: its keys as its grouped subquery's columns. */
interface KeyColumnsScope {
  readonly columns: ReadonlyMap<object, string>;
  /** Set while the grouped subquery's own columns render: inside it the keys are not columns yet. */
  suspended: boolean;
}

/**
 * The grouping keys of the grouped queries whose SELECT / HAVING is being rendered, as the columns of their grouped
 * subquery — for the subqueries in them that build their statement in a context of their own. @internal
 *
 * A grouped query with an expression key reads its rows through a subquery that computes the keys,
 * `FROM (SELECT … AS "<key>" …) "q1"`: above it a key exists only as `"q1"."<key>"`. The grouped query's SELECT and
 * HAVING render the keys so through `SqlBuildContext.substitute`, and so does everything that builds in that same
 * context (an aliased scope, a set or CTE-rooted subquery). A subquery made with `asSubquery()` builds its statement
 * in a context of its own, where no substitution is set: a key it correlated on rendered as the column or expression
 * it is computed from — of a table only the grouped subquery reads (`42P01 missing FROM-clause entry`), or, in a
 * subquery over that same table, of the subquery's own row, so the correlation compared that row with itself and
 * held for every group, silently. The conditions and `sql` fragments therefore also read here what a key renders as
 * (`substitutedSql` in conditions.ts).
 *
 * - Matched by identity — the key objects of the grouped row. A nested query's own columns are objects of its own
 *   mock row, whatever table they name, and render as themselves.
 * - Each grouped subquery in scope has an alias of its own ({@link subqueryAlias}): `"q1"`, and `"q2"` for one
 *   nested in its SELECT / HAVING, … — so a key of an enclosing query still names its subquery inside a nested
 *   grouped query, at any depth. They all used to be `"q1"`, and the nested query's subquery hid the enclosing one.
 * - Suspended while the grouped subquery's own columns render (its keys and aggregate arguments, computed from the
 *   rows): in there the keys are not columns yet, while an enclosing grouped subquery is in scope.
 *
 * Rendering is synchronous: a scope lives for the call that renders under it.
 */
export class GroupedKeyColumns {
  private static readonly scopes: KeyColumnsScope[] = [];

  private constructor() {
    // static class — never instantiated
  }

  /**
   * The alias of the grouped subquery a grouped query starts rendering now: `"q1"` at the top, past every grouped
   * subquery in scope when it is nested in their SELECT / HAVING (or in their own columns).
   */
  static subqueryAlias(): string {
    return `q${GroupedKeyColumns.scopes.length + 1}`;
  }

  /** Runs `render` with the grouping keys `columns` (a key object → `"q<n>"."<key>"`) in scope. */
  static render<T>(columns: ReadonlyMap<object, string>, render: () => T): T {
    GroupedKeyColumns.scopes.push({ columns, suspended: false });

    try {
      return render();
    } finally {
      GroupedKeyColumns.scopes.pop();
    }
  }

  /** Runs `render` inside the grouped subquery whose keys `columns` are: there the keys render as what they are. */
  static renderInsideSubquery<T>(columns: ReadonlyMap<object, string>, render: () => T): T {
    const scopes = GroupedKeyColumns.scopes;
    let scope: KeyColumnsScope | undefined;

    for (let i = scopes.length - 1; i >= 0 && scope === undefined; i--) {
      if (scopes[i].columns === columns && !scopes[i].suspended) {
        scope = scopes[i];
      }
    }

    if (scope === undefined) {
      return render();
    }

    scope.suspended = true;

    try {
      return render();
    } finally {
      scope.suspended = false;
    }
  }

  /** The column `value` reads as, when it is a grouping key of a grouped subquery in scope. */
  static columnOf(value: object): string | undefined {
    const scopes = GroupedKeyColumns.scopes;

    for (let i = scopes.length - 1; i >= 0; i--) {
      if (!scopes[i].suspended) {
        const column = scopes[i].columns.get(value);

        if (column !== undefined) {
          return column;
        }
      }
    }

    return undefined;
  }

  /** Whether `value` is a grouping key of a grouped query being rendered, its own subquery's columns included. */
  static isKey(value: object): boolean {
    return GroupedKeyColumns.scopes.some(scope => scope.columns.has(value));
  }
}
