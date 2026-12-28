export interface Wallet {
  availableMinor: string;
  lockedMinor: string;
  granted: boolean;
  ready: boolean;
  grantId?: string;
}
export interface Entry {
  operationId: string;
  kind: string;
  amountMinor: string;
  afterMinor: string;
  createdAt: string;
}
export interface Receipt {
  kind: string;
  requestId: string;
  operationId?: string;
  feeMinor?: string;
  createdAt?: string;
  status: 'confirmed' | 'rejected';
  code?: string;
  amountMinor: string;
  revision: string;
}
export interface Session {
  accessToken: string;
  user: {id: string; roles: string[]; username?: string | null};
}
export function bc(value: string): string {
  const amount = BigInt(value);
  const abs = amount < 0n ? -amount : amount;
  return (
    (amount < 0n ? '−' : '') +
    (abs / 100n).toLocaleString('ru-RU') +
    ',' +
    String(abs % 100n).padStart(2, '0') +
    ' BC'
  );
}
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly details?: unknown,
  ) {
    super(code);
  }
}
const requestTimeoutMs = 15_000;

export class EconomyClient {
  private token = '';
  constructor(private readonly expired: () => void) {}
  async login(initData: string): Promise<Session['user']> {
    const session = await this.request<Session>('/auth/telegram', 'POST', {initData});
    this.token = session.accessToken;
    return session.user;
  }
  clear(): void {
    this.token = '';
  }
  async request<T>(
    path: string, method = 'GET', body?: unknown,
    options: {keepSessionOnForbidden?: boolean; signal?: AbortSignal} = {},
  ): Promise<T> {
    const token = this.token;
    const timeout = AbortSignal.timeout(requestTimeoutMs);
    const response = await fetch('/api/v1' + path, {
      method,
      signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
      redirect: 'error',
      cache: 'no-store',
      headers: {
        ...(token ? {Authorization: 'Bearer ' + token} : {}),
        ...(body ? {'Content-Type': 'application/json'} : {}),
      },
      ...(body ? {body: JSON.stringify(body)} : {}),
    });
    if (token !== this.token) throw new ApiError(401, 'expired');
    if ((response.status === 401 || (response.status === 403 && !options.keepSessionOnForbidden)) && token) this.expired();
    if (response.status === 204) return undefined as T;
    const result = await response.json();
    if ((response.ok || response.status === 422) && token !== this.token) throw new ApiError(401, 'expired');
    if (!response.ok && !(result.status === 'rejected' && result.requestId))
      throw new ApiError(response.status, result.code, response.status === 422 ? result : undefined);
    return result as T;
  }
}

export interface Policy {
  revision: string;
  values: Record<string, string>;
  resetValues?: Record<string, string>;
}

export interface TreasurySummary {
  configured: boolean;
  initialMinor: string;
  reserveMinor: string;
  lockedMinor: string;
  supplyMinor: string;
  feesMinor: string;
  turnoverMinor: string;
  startCovered: boolean;
}
export interface Preview extends TreasurySummary {
  targetBeforeMinor: string;
  targetAfterMinor: string;
  reserveAfterMinor: string;
  supplyAfterMinor: string;
  confirmation: string;
  code?: string;
}
interface AuditBalance {
  walletId: string;
  availableMinor: string;
}

type AuditValues = Record<string, string> | AuditBalance[];

export interface EconomyEvent {
  id: string;
  actorId: string;
  reason: string;
  createdAt: string;
  kind: string;
  parameters: {
    target?: string;
    ownerId?: string;
    amountMinor?: string;
    values?: Record<string, string>;
    clear?: string[];
  };
  result: Receipt & {before?: AuditValues; after?: AuditValues};
}
