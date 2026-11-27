import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

export type UserRole = 'admin' | 'analyst' | 'viewer';

export interface AuthTokenClaims {
  sub: string;
  tenantId: string;
  email: string;
  role: UserRole;
  jti: string;
  tokenType: 'access' | 'refresh';
}

interface OtpChallenge {
  code: string;
  expiresAtMs: number;
  used: boolean;
}

interface RefreshRecord {
  jti: string;
  userId: string;
  tenantId: string;
  email: string;
  role: UserRole;
  rotated: boolean;
  revoked: boolean;
}

export class AuthService {
  private readonly secret: string;
  private readonly accessTtlSeconds: number;
  private readonly refreshTtlSeconds: number;
  private readonly otpChallenges = new Map<string, OtpChallenge>();
  private readonly refreshStore = new Map<string, RefreshRecord>();
  private readonly revokedAccessJtis = new Set<string>();

  constructor(options?: { secret?: string; accessTtlSeconds?: number; refreshTtlSeconds?: number }) {
    this.secret = options?.secret ?? process.env.JWT_SECRET ?? 'lendguard-test-jwt-secret-key-2026';
    this.accessTtlSeconds = options?.accessTtlSeconds ?? 900; // 15 min
    this.refreshTtlSeconds = options?.refreshTtlSeconds ?? 86400; // 24 h
  }

  issueOtp(email: string, ttlMs = 300_000): string {
    const normalized = email.trim().toLowerCase();
    const code = process.env.NODE_ENV === 'test' ? '123456' : String(crypto.randomInt(100000, 999999));
    this.otpChallenges.set(normalized, {
      code,
      expiresAtMs: Date.now() + ttlMs,
      used: false
    });
    return code;
  }

  verifyOtp(email: string, code: string): { ok: true } | { ok: false; reason: string } {
    const normalized = email.trim().toLowerCase();
    const record = this.otpChallenges.get(normalized);
    if (!record) return { ok: false, reason: 'OTP not requested' };
    if (record.used) return { ok: false, reason: 'OTP already consumed' };
    if (Date.now() > record.expiresAtMs) return { ok: false, reason: 'OTP expired' };
    if (record.code !== code) return { ok: false, reason: 'Invalid OTP code' };
    record.used = true;
    return { ok: true };
  }

  issueTokenPair(user: {
    id: string;
    tenantId: string;
    email: string;
    role: UserRole;
  }, overrides?: { accessTtlSeconds?: number }): {
    accessToken: string;
    refreshToken: string;
    expiresInSeconds: number;
  } {
    const accessJti = crypto.randomUUID();
    const refreshJti = crypto.randomUUID();
    const ttl = overrides?.accessTtlSeconds ?? this.accessTtlSeconds;

    const accessClaims: AuthTokenClaims = {
      sub: user.id,
      tenantId: user.tenantId,
      email: user.email,
      role: user.role,
      jti: accessJti,
      tokenType: 'access'
    };

    const refreshClaims: AuthTokenClaims = {
      sub: user.id,
      tenantId: user.tenantId,
      email: user.email,
      role: user.role,
      jti: refreshJti,
      tokenType: 'refresh'
    };

    this.refreshStore.set(refreshJti, {
      jti: refreshJti,
      userId: user.id,
      tenantId: user.tenantId,
      email: user.email,
      role: user.role,
      rotated: false,
      revoked: false
    });

    const accessToken = jwt.sign(accessClaims, this.secret, { expiresIn: ttl });
    const refreshToken = jwt.sign(refreshClaims, this.secret, { expiresIn: this.refreshTtlSeconds });

    return { accessToken, refreshToken, expiresInSeconds: ttl };
  }

  verifyAccessToken(token: string): AuthTokenClaims {
    const decoded = jwt.verify(token, this.secret) as AuthTokenClaims;
    if (decoded.tokenType !== 'access') {
      throw new Error('Invalid token type: expected access token');
    }
    if (this.revokedAccessJtis.has(decoded.jti)) {
      throw new Error('Access token has been revoked');
    }
    return decoded;
  }

  rotateRefreshToken(refreshToken: string): {
    accessToken: string;
    refreshToken: string;
    expiresInSeconds: number;
    claims: AuthTokenClaims;
  } {
    const decoded = jwt.verify(refreshToken, this.secret) as AuthTokenClaims;
    if (decoded.tokenType !== 'refresh') {
      throw new Error('Invalid token type: expected refresh token');
    }
    const stored = this.refreshStore.get(decoded.jti);
    if (!stored || stored.revoked || stored.rotated) {
      // Reuse detection: revoke all refresh tokens for this user
      for (const rec of this.refreshStore.values()) {
        if (rec.userId === decoded.sub) rec.revoked = true;
      }
      throw new Error('Refresh token revoked or already rotated');
    }

    stored.rotated = true;
    const pair = this.issueTokenPair({
      id: stored.userId,
      tenantId: stored.tenantId,
      email: stored.email,
      role: stored.role
    });
    return { ...pair, claims: decoded };
  }

  revokeSession(accessToken?: string, refreshToken?: string): void {
    if (accessToken) {
      try {
        const decoded = jwt.verify(accessToken, this.secret, { ignoreExpiration: true }) as AuthTokenClaims;
        if (decoded?.jti) this.revokedAccessJtis.add(decoded.jti);
      } catch {
        // Ignore malformed tokens during logout
      }
    }
    if (refreshToken) {
      try {
        const decoded = jwt.verify(refreshToken, this.secret, { ignoreExpiration: true }) as AuthTokenClaims;
        const stored = this.refreshStore.get(decoded.jti);
        if (stored) stored.revoked = true;
      } catch {
        // Ignore malformed tokens during logout
      }
    }
  }
}
