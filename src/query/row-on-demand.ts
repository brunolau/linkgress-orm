/** What a row answers to for as long as it is read on demand (see {@link isReadOnDemand}). */
const ON_DEMAND = Symbol('linkgress.onDemand');

/** Whether `row` is still read on demand: nothing has looked at it as an object yet, let alone changed it. @internal */
export function isReadOnDemand(row: object): boolean {
  return ON_DEMAND in row;
}

/**
 * The proxy handler of a row whose members are built when they are read: a callback reads a few columns of a table that
 * may have a hundred.
 *
 * The first operation that looks at the row as an object (`{ ...row }`, `Object.keys(row)`, an assignment) puts every
 * member on the row itself, and the handler gives up its traps: from then on it is the plain object it stands for.
 * @internal
 */
export abstract class RowOnDemand implements ProxyHandler<any> {
  /** Whether the row has a member of that name. */
  protected abstract holds(name: string | symbol): boolean;

  /** The member `name`, one the row {@link holds}. */
  protected abstract read(name: any): unknown;

  /** Puts every member on `row` itself. */
  protected abstract define(row: any): void;

  get(row: any, name: string | symbol): unknown {
    return this.holds(name) ? this.read(name) : row[name];
  }

  has(row: any, name: string | symbol): boolean {
    return this.holds(name) || name in row || name === ON_DEMAND;
  }

  ownKeys(row: any): Array<string | symbol> {
    return Reflect.ownKeys(this.filled(row));
  }

  getOwnPropertyDescriptor(row: any, name: string | symbol): PropertyDescriptor | undefined {
    return Reflect.getOwnPropertyDescriptor(this.holds(name) ? this.filled(row) : row, name);
  }

  set(row: any, name: string | symbol, value: unknown): boolean {
    return Reflect.set(this.filled(row), name, value);
  }

  defineProperty(row: any, name: string | symbol, descriptor: PropertyDescriptor): boolean {
    return Reflect.defineProperty(this.filled(row), name, descriptor);
  }

  deleteProperty(row: any, name: string | symbol): boolean {
    return Reflect.deleteProperty(this.filled(row), name);
  }

  private filled(row: any): any {
    const traps: ProxyHandler<any> = this;
    traps.get = traps.has = traps.ownKeys = traps.getOwnPropertyDescriptor = undefined;
    traps.set = traps.defineProperty = traps.deleteProperty = undefined;
    this.define(row);

    return row;
  }
}
