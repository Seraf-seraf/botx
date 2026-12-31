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
  tokenType?: 'Bearer';
  expiresAt?: string;
  refreshToken?: string;
  refreshExpiresAt?: string;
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
const refreshLeewayMs = 60_000;

function validUser(value: unknown): value is Session['user'] {
  if (!value || typeof value !== 'object') return false;
  const user = value as Partial<Session['user']>;
  return typeof user.id === 'string' && Array.isArray(user.roles) && user.roles.every((role) => typeof role === 'string');
}

function validSession(session: Session, requireRefresh: boolean): boolean {
  if (typeof session.accessToken !== 'string' || !session.accessToken || !validUser(session.user)) return false;
  if (!session.refreshToken) return !requireRefresh;
  return session.tokenType === 'Bearer' && Boolean(session.expiresAt && session.refreshExpiresAt) &&
    Number.isFinite(Date.parse(session.expiresAt!)) && Number.isFinite(Date.parse(session.refreshExpiresAt!));
}

export class EconomyClient {
  private token = '';
  private refreshToken = '';
  private renewAt = Number.NaN;
  private generation = 0;
  private logoutStarted = false;
  private refreshFlight: Promise<void> | undefined;
  constructor(
    private readonly expired: () => void,
    private readonly renewed?: (user: Session['user']) => void,
  ) {}
  async login(initData: string): Promise<Session['user']> {
    const generation = this.generation;
    const session = await this.request<Session>('/auth/telegram', 'POST', {initData});
    if (generation !== this.generation || this.logoutStarted) throw new ApiError(401, 'expired');
    if (!validSession(session, false)) throw new ApiError(502, 'invalid_session');
    this.install(session);
    return session.user;
  }
  clear(): void {
    this.generation++;
    this.token = '';
    this.refreshToken = '';
    this.renewAt = Number.NaN;
    this.logoutStarted = false;
    this.refreshFlight = undefined;
  }
  private install(session: Session): void {
    this.token = session.accessToken;
    this.refreshToken = session.refreshToken ?? '';
    const expiresAt = session.expiresAt ? Date.parse(session.expiresAt) : Number.NaN;
    const remainingMs = Math.max(0, expiresAt - Date.now());
    this.renewAt = expiresAt - Math.min(refreshLeewayMs, remainingMs / 2);
  }
  private invalidate(generation: number): void {
    if (generation !== this.generation) return;
    const authenticated = Boolean(this.token);
    this.clear();
    if (authenticated) this.expired();
  }
  private refresh(): Promise<void> {
    if (this.refreshFlight) return this.refreshFlight;
    const refreshToken = this.refreshToken;
    const generation = this.generation;
    if (!refreshToken) return Promise.reject(new ApiError(401, 'expired'));
    // Let the server decide if renewal is still possible despite device clock skew.
    const flight = (async (): Promise<void> => {
      const response = await fetch('/api/v1/auth/refresh', {
        method: 'POST',
        signal: AbortSignal.timeout(requestTimeoutMs),
        redirect: 'error',
        cache: 'no-store',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({refreshToken}),
      });
      if (generation !== this.generation) throw new ApiError(401, 'expired');
      let result: Session & {code?: string};
      try {
        result = await response.json() as Session & {code?: string};
      } catch {
        if (response.status === 401 && !this.logoutStarted) this.invalidate(generation);
        throw new ApiError(response.status, response.status === 401 ? 'expired' : 'refresh_failed');
      }
      if (response.status === 401) {
        if (!this.logoutStarted) this.invalidate(generation);
        throw new ApiError(response.status, result.code ?? 'expired');
      }
      if (!response.ok) throw new ApiError(response.status, result.code ?? 'refresh_failed');
      if (!validSession(result, true)) {
        throw new ApiError(502, 'invalid_session');
      }
      if (generation !== this.generation || refreshToken !== this.refreshToken) throw new ApiError(401, 'expired');
      this.install(result);
      this.renewed?.(result.user);
    })();
    this.refreshFlight = flight;
    void flight.finally((): void => {
      if (this.refreshFlight === flight) this.refreshFlight = undefined;
    }).catch((): void => {});
    return flight;
  }
  // Only wait here before sending a command or after its explicit refusal.
  // A cancelled wait cannot have committed a write, unlike a late response.
  private async renewForRequest(generation: number): Promise<void> {
    try {
      await this.refresh();
    } catch (error) {
      if (this.logoutStarted || generation !== this.generation || (error instanceof ApiError && error.status === 401)) {
        throw new ApiError(401, 'unauthorized');
      }
      throw error;
    }
  }
  async request<T>(
    path: string, method = 'GET', body?: unknown,
    options: {keepSessionOnForbidden?: boolean; signal?: AbortSignal} = {},
  ): Promise<T> {
    const generation = this.generation;
    const logout = path === '/auth/session' && method === 'DELETE';
    if (logout) this.logoutStarted = true;
    else if (this.logoutStarted) throw new ApiError(401, 'unauthorized');
    const serialized = body ? JSON.stringify(body) : undefined;
    if (options.signal?.aborted) throw options.signal.reason;
    if (logout) {
      if (this.refreshFlight) await this.refreshFlight.catch((): void => {});
    } else if (this.refreshFlight || (this.refreshToken && this.renewAt <= Date.now())) {
      await this.renewForRequest(generation);
    }
    if (generation !== this.generation || (!logout && this.logoutStarted)) throw new ApiError(401, 'unauthorized');
    let token = this.token;
    const send = async (bearer: string): Promise<Response> => {
      const timeout = AbortSignal.timeout(requestTimeoutMs);
      return fetch('/api/v1' + path, {
        method,
        signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
        redirect: 'error',
        cache: 'no-store',
        headers: {
          ...(bearer ? {Authorization: 'Bearer ' + bearer} : {}),
          ...(serialized ? {'Content-Type': 'application/json'} : {}),
        },
        ...(serialized ? {body: serialized} : {}),
      });
    };
    let response = await send(token);
    if (!logout && response.status === 401 && token && generation === this.generation && !this.logoutStarted &&
      (this.refreshToken || token !== this.token)) {
      if (token === this.token || this.refreshFlight) await this.renewForRequest(generation);
      if (generation !== this.generation || this.logoutStarted) throw new ApiError(401, 'unauthorized');
      token = this.token;
      response = await send(token);
    }
    if (generation !== this.generation || (!logout && this.logoutStarted)) {
      throw new ApiError(401, response.status === 401 ? 'unauthorized' : 'expired');
    }
    // Another exchange may have rotated this bearer before its reply reaches us.
    if (!logout && response.status === 401 && token && token === this.token && !this.refreshFlight) {
      this.invalidate(generation);
    }
    if (response.status === 403 && token && !this.refreshToken && !options.keepSessionOnForbidden) this.invalidate(generation);
    if (response.status === 204) return undefined as T;
    const result = await response.json() as {status?: string; requestId?: string; code: string};
    if ((response.ok || response.status === 422) && (generation !== this.generation || (!logout && this.logoutStarted))) {
      throw new ApiError(401, 'expired');
    }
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

type AuditActor =
  | {actorId: string; actorBotId?: never}
  | {actorBotId: string; actorId?: never};

export type EconomyEvent = AuditActor & {
  id: string;
  reason: string;
  createdAt: string;
  kind: string;
  parameters: {
    botId?: string;
    expectedDividendDay?: string;
    target?: string;
    ownerId?: string;
    amountMinor?: string;
    values?: Record<string, string>;
    clear?: string[];
  };
  result: Receipt & {botId?: string; before?: AuditValues; after?: AuditValues};
};
