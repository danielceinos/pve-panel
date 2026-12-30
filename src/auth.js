import fp from 'fastify-plugin';
import jwt from '@fastify/jwt';
import bcrypt from 'bcryptjs';
import { config } from './config.js';
import { db, audit } from './db.js';
import * as totp from './totp.js';
import * as oidc from './oidc.js';
import { checkInvitation, acceptInvitation } from './invite.js';
import * as passkeys from './passkeys.js';
import {
  createSession, securityVersion, sessionIsValid, revokeSession, authEpoch,
  createAuthTransaction, authTransactionIsValid, takeAuthTransaction,
} from './sessions.js';

// Password sign-ins per minute and address. Only the test suite raises it (all
// browser tests sign in from 127.0.0.1 within a minute).
const SIGNIN_LIMIT = Math.max(1, Number(process.env.SIGNIN_RATE_LIMIT) || 10);

const SESSION_HOURS = 8;
// Compared against when the email is unknown, so response time
// doesn't reveal which accounts exist.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12);

const findByEmail = db.prepare('SELECT * FROM users WHERE email = ?');
const findById = db.prepare(`
  SELECT id, email, is_admin, can_create, max_servers, max_cores, max_memory_mb, max_disk_gb,
         deleting, security_version
  FROM users WHERE id = ?
`);
const findUserById = db.prepare('SELECT * FROM users WHERE id = ?');

/**
 * Registered once per server with its own scope:
 *   customer: cookie "panel_session",       any user may sign in
 *   admin:    cookie "panel_admin_session", administrators only
 * Browsers send cookies to every port of a host, so each scope uses its own
 * cookie name, its own signing key and a scope claim that is checked on
 * every request. A customer session is useless on the admin port.
 */
async function authPlugin(app, { scope }) {
  const adminOnly = scope === 'admin';
  const cookieName = adminOnly ? 'panel_admin_session' : 'panel_session';

  await app.register(jwt, {
    secret: adminOnly ? `${config.jwtSecret}:admin` : config.jwtSecret,
    cookie: { cookieName, signed: false },
    sign: { expiresIn: `${SESSION_HOURS}h` },
  });

  app.decorateRequest('account', null);
  app.decorateRequest('sessionId', null);

  app.decorate('authenticate', async (req, reply) => {
    try {
      await req.jwtVerify();
    } catch {
      return reply.code(401).send({ error: 'Sign in to continue' });
    }
    if (req.user.scope !== scope) return reply.code(401).send({ error: 'Sign in to continue' });
    // Every session cookie must carry both the session id and the account's
    // security version. Older tokens without them fail closed.
    const { sid, sv } = req.user;
    if (typeof sid !== 'string' || !sid || !Number.isInteger(sv)) {
      return reply.code(401).send({ error: 'Sign in to continue' });
    }
    // Re-check the database so deleted users and revoked admins lose access immediately.
    const account = findById.get(req.user.sub);
    if (!account || account.deleting || (adminOnly && !account.is_admin)) {
      return reply.code(401).send({ error: 'Sign in to continue' });
    }
    if (account.security_version !== sv || !sessionIsValid(sid, account.id, scope, sv)) {
      return reply.code(401).send({ error: 'Sign in to continue' });
    }
    // Internal sessions exist only for in-process panel dispatch (MCP tools).
    // They must never reach sign-in/session or token/credential management.
    if (req.user.internal) {
      const { method, url } = req.user.internal;
      if (method !== req.method || url !== req.raw.url || !internalDestination(method, url)) {
        return reply.code(401).send({ error: 'Sign in to continue' });
      }
    }
    req.account = account;
    req.sessionId = sid;
  });

  app.decorate('requireAdmin', app.authenticate);

  const cookieOpts = (maxAge) => ({
    path: '/', httpOnly: true, secure: config.cookieSecure, sameSite: 'strict', maxAge,
  });
  const pendingCookie = `${cookieName}_2fa`;
  const me = (u) => ({ id: u.id, email: u.email, isAdmin: !!u.is_admin });

  function internalDestination(method, url) {
    if (!['GET', 'POST', 'DELETE'].includes(method) || typeof url !== 'string') return false;
    const path = url.split('?')[0];
    if (/[\\]|%(?:2e|2f|5c)/i.test(path) || path.split('/').some((part) => part === '.' || part === '..')) return false;
    return (method === 'GET' && (path === '/api/account' || path === '/api/templates' || path.startsWith('/api/tasks/')))
      || path === '/api/vms' || path.startsWith('/api/vms/');
  }

  function issueSession(userId, ttlSeconds = SESSION_HOURS * 3600, { internal, iat, exp, version = securityVersion(userId) } = {}) {
    const { id: sid } = createSession(userId, scope, ttlSeconds, version);
    const payload = { sub: userId, scope, sid, sv: version };
    if (internal) payload.internal = internal;
    if (iat !== undefined) payload.iat = iat;
    if (exp !== undefined) payload.exp = exp;
    const token = app.jwt.sign(payload, { expiresIn: `${ttlSeconds}s` });
    return { token, sid, version };
  }

  async function startSession(req, reply, user, how) {
    const { token } = issueSession(user.id, SESSION_HOURS * 3600, { version: user.security_version });
    req.account = user;
    audit(req, null, adminOnly ? 'admin_login' : 'login', how === 'passkey' ? { passkey: true } : how ? { twoFactor: how } : null);
    return reply
      .clearCookie(pendingCookie, { path: '/' })
      .setCookie(cookieName, token, cookieOpts(SESSION_HOURS * 3600))
      .send(me(user));
  }

  /** Security change for the signed-in account: revoke all sessions and keep only the current one. */
  function rotateSession(req, reply, userId) {
    // Keep the original sign-in time and expiry. A security change is not a
    // fresh authentication and must not extend the recent-sign-in window.
    const ttl = req.user.exp - Math.floor(Date.now() / 1000);
    if (ttl <= 0 || securityVersion(userId) !== req.user.sv + 1) return;
    const { token } = issueSession(userId, ttl, { iat: req.user.iat, exp: req.user.exp, version: req.user.sv + 1 });
    reply.clearCookie(pendingCookie, { path: '/' }).setCookie(cookieName, token, cookieOpts(ttl));
  }

  // Short-lived scoped session for server-side dispatch through app.inject()
  // (for example MCP tools calling the normal customer API). It is a normal
  // session row checked by authenticate(); the caller ends it after dispatch.
  app.decorate('createInternalSession', (userId, { method, url }) => {
    if (!internalDestination(method, url)) throw new Error('Internal dispatch destination not allowed');
    const { token, sid } = issueSession(userId, 60, { internal: { method, url } });
    return { token, end: () => revokeSession(sid, userId, scope) };
  });

  /** Password was right; the second step is pending for 5 minutes. */
  function pendingToken(user, stage) {
    const version = user.security_version;
    const { id: sid } = createSession(user.id, `${scope}:2fa`, 300, version);
    return app.jwt.sign({ sub: user.id, scope: `${scope}:2fa`, stage, sid, sv: version }, { expiresIn: '5m' });
  }

  function pending(reply, user, stage) {
    const token = pendingToken(user, stage);
    return reply.setCookie(pendingCookie, token, cookieOpts(300)).send({ twoFactor: stage });
  }

  function pendingUser(req, stage) {
    try {
      const claim = app.jwt.verify(req.cookies[pendingCookie] ?? '');
      if (claim.scope !== `${scope}:2fa` || claim.stage !== stage) return null;
      if (!Number.isInteger(claim.sv)) return null;
      const user = findUserById.get(claim.sub);
      if (!user || user.deleting || (adminOnly && !user.is_admin)) return null;
      if (user.security_version !== claim.sv || !sessionIsValid(claim.sid, user.id, `${scope}:2fa`, claim.sv)) return null;
      return user;
    } catch {
      return null;
    }
  }
  function revokePending(req) {
    try {
      const claim = app.jwt.verify(req.cookies[pendingCookie] ?? '');
      if (claim.scope === `${scope}:2fa`) revokeSession(claim.sid, claim.sub, claim.scope);
    } catch { /* missing, invalid or expired */ }
  }
  const expired = (reply) => reply.code(401).send({ error: 'The sign-in took too long. Please start again.', restart: true });

  app.post('/api/auth/login', {
    config: { rateLimit: { max: SIGNIN_LIMIT, timeWindow: '1 minute' } },
    schema: {
      body: {
        type: 'object',
        required: ['email', 'password'],
        properties: {
          email: { type: 'string', maxLength: 254 },
          password: { type: 'string', maxLength: 200 },
        },
      },
    },
  }, async (req, reply) => {
    if (!config.auth.password[scope]) {
      return reply.code(403).send({ error: 'Signing in with a password is turned off. Use single sign-on.' });
    }
    const { email, password } = req.body;
    const epoch = authEpoch();
    let user = findByEmail.get(email.trim());
    const ok = await bcrypt.compare(password, user?.password_hash ?? DUMMY_HASH);
    const current = user && findUserById.get(user.id);

    // Non-admins get the same answer as a wrong password on the admin port.
    if (!user || !ok || epoch !== authEpoch() || !current || current.security_version !== user.security_version
        || current.deleting || (adminOnly && !current.is_admin)) {
      audit(req, null, adminOnly ? 'admin_login_failed' : 'login_failed', { email });
      return reply.code(401).send({ error: 'Email or password is incorrect' });
    }
    user = current;
    if (user.totp_enabled) return pending(reply, user, 'verify');
    if (user.totp_required) return pending(reply, user, 'setup');
    return startSession(req, reply, user, null);
  });

  // Second step: authenticator code or recovery code
  app.post('/api/auth/2fa/verify', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { body: { type: 'object', required: ['code'], properties: { code: { type: 'string', maxLength: 20 } } } },
  }, async (req, reply) => {
    const user = pendingUser(req, 'verify');
    if (!user) return expired(reply);
    const how = totp.verify(user.id, req.body.code);
    if (!how) {
      audit({ account: user, ip: req.ip }, null, adminOnly ? 'admin_login_failed' : 'login_failed', { email: user.email, twoFactor: true });
      return reply.code(401).send({ error: 'That code is not correct. Check the time on your phone and try the newest code.' });
    }
    revokePending(req);
    return startSession(req, reply, user, how);
  });

  // Required 2FA not set up yet: enrol before the first session
  app.post('/api/auth/2fa/setup', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    const user = pendingUser(req, 'setup');
    if (!user) return expired(reply);
    const setup = await totp.beginSetup(user.id, user.security_version);
    if (!pendingUser(req, 'setup')) return expired(reply);
    return setup;
  });

  app.post('/api/auth/2fa/activate', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { body: { type: 'object', required: ['code'], properties: { code: { type: 'string', maxLength: 10 } } } },
  }, async (req, reply) => {
    const user = pendingUser(req, 'setup');
    if (!user) return expired(reply);
    const codes = totp.activate(user.id, String(req.body.code).replace(/\s/g, ''), user.security_version);
    if (!codes) return reply.code(400).send({ error: 'That code is not correct. Enter the 6-digit code your app shows now.' });
    audit({ account: user, ip: req.ip }, null, 'twofa_enabled');
    // Enabling 2FA is a credential change: any old sessions and pending flows stop working.
    if (securityVersion(user.id) !== user.security_version + 1) return expired(reply);
    const { token } = issueSession(user.id, SESSION_HOURS * 3600, { version: user.security_version + 1 });
    req.account = user;
    audit(req, null, adminOnly ? 'admin_login' : 'login', { twoFactor: 'setup' });
    return reply
      .clearCookie(pendingCookie, { path: '/' })
      .setCookie(cookieName, token, cookieOpts(SESSION_HOURS * 3600))
      .send({ ...me(user), recoveryCodes: codes });
  });

  // ---- Invitations: set your own password (customer portal) -------------------
  if (!adminOnly) {
    const tokenBody = { type: 'string', minLength: 40, maxLength: 60, pattern: '^[A-Za-z0-9_-]+$' };
    app.post('/api/invite/check', {
      config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
      schema: { body: { type: 'object', required: ['token'], properties: { token: tokenBody } } },
    }, async (req) => checkInvitation(req.body.token));

    app.post('/api/invite/accept', {
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
      schema: {
        body: {
          type: 'object',
          required: ['token', 'password'],
          properties: { token: tokenBody, password: { type: 'string', minLength: 12, maxLength: 200 } },
        },
      },
    }, async (req) => acceptInvitation(req, req.body.token, req.body.password));
  }

  // ---- Sign-in options + OIDC ---------------------------------------------------
  const ssoHere = oidc.oidcEnabledFor(scope);

  app.get('/api/auth/options', async (req) => ({
    password: config.auth.password[scope],
    passkeys: passkeys.relyingParty(scope, req).usable,
    oidc: ssoHere
      ? { enabled: true, label: config.oidc.label, startUrl: `${config.oidc.publicUrl[scope]}/api/auth/oidc/start` }
      : { enabled: false },
  }));

  // Which second step is waiting (after single sign-on redirected back)
  app.get('/api/auth/2fa/pending', async (req, reply) => {
    for (const stage of ['verify', 'setup']) {
      const user = pendingUser(req, stage);
      if (user) return { stage, email: user.email };
    }
    return expired(reply);
  });

  if (ssoHere) {
    const txCookie = `${cookieName}_oidc`;
    // Lax, not Strict: the provider sends the browser back cross-site, and the
    // transaction cookie must come along. It lives 10 minutes and is used once.
    const txOpts = {
      path: '/api/auth', httpOnly: true, secure: config.cookieSecure, sameSite: 'lax', maxAge: 600,
    };

    // Continue on our own site with a same-site navigation, so the Strict
    // session cookie is sent (it isn't on a redirect chain started elsewhere).
    const continueTo = (reply, target) => reply
      .header('Cache-Control', 'no-store')
      .type('text/html')
      .send(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="refresh" content="0;url=${target}"><title>Signing in…</title></head>
<body style="font-family:system-ui,sans-serif;padding:40px">Signing in… <a href="${target}">Continue</a></body></html>`);

    const fail = (req, reply, code, detail) => {
      req.log.warn({ code, detail }, 'single sign-on failed');
      audit(req, null, adminOnly ? 'admin_sso_login_failed' : 'sso_login_failed', { reason: code, detail: String(detail ?? '').slice(0, 300) });
      return continueTo(reply.clearCookie(txCookie, { path: txOpts.path }), `/?sso_error=${encodeURIComponent(code)}`);
    };

    const publicOrigin = new URL(config.oidc.publicUrl[scope]).origin;

    app.get('/api/auth/oidc/start', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
      // The sign-in cookie must be set on the same address the provider sends
      // the browser back to. If the panel was opened under another address
      // (IP instead of name, other port, tunnel), start again on the right one.
      const here = `${req.protocol}://${req.host}`;
      if (here.toLowerCase() !== publicOrigin.toLowerCase()) {
        req.log.info({ here, publicOrigin }, 'single sign-on started on another address; moving to the configured one');
        return reply.redirect(`${publicOrigin}/api/auth/oidc/start`);
      }
      try {
        const epoch = authEpoch();
        const { url, tx } = await oidc.startLogin(scope);
        if (epoch !== authEpoch()) return fail(req, reply, 'expired', 'account security changed');
        const txid = createAuthTransaction(scope);
        const token = app.jwt.sign({ scope: `${scope}:oidc`, ...tx, epoch, txid }, { expiresIn: '10m' });
        return reply.header('Cache-Control', 'no-store').setCookie(txCookie, token, txOpts).redirect(url);
      } catch (err) {
        return fail(req, reply, 'unavailable', err.message);
      }
    });

    app.get('/api/auth/oidc/callback', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
      let tx;
      const raw = req.cookies[txCookie];
      try {
        tx = app.jwt.verify(raw ?? '');
        if (tx.scope !== `${scope}:oidc` || !Number.isInteger(tx.epoch) || tx.epoch !== authEpoch()
            || !authTransactionIsValid(tx.txid, scope)) throw new Error('expired');
      } catch (err) {
        // Say precisely why, for the activity log and the panel log.
        const why = !raw
          ? `the browser brought no sign-in cookie to ${req.protocol}://${req.host}. Usual causes: the sign-in `
            + 'was started under another address than the configured public URL, the browser blocks cookies, '
            + `or COOKIE_SECURE=true on a plain-http address other than localhost`
          : /expired/i.test(err.message) ? 'the sign-in took longer than 10 minutes'
          : `the sign-in cookie was not valid (${err.message})`;
        return fail(req, reply, 'expired', why);
      }
      reply.clearCookie(txCookie, { path: txOpts.path });

      if (req.query.error) {
        takeAuthTransaction(tx.txid, scope);
        return fail(req, reply, req.query.error === 'access_denied' ? 'denied' : 'failed',
          `${req.query.error}: ${req.query.error_description ?? ''}`);
      }

      let claims;
      try {
        claims = await oidc.finishLogin(scope, req.query, tx);
      } catch (err) {
        takeAuthTransaction(tx.txid, scope);
        return fail(req, reply, 'failed', err.message);
      }
      if (tx.epoch !== authEpoch() || !takeAuthTransaction(tx.txid, scope)) {
        return fail(req, reply, 'expired', 'sign-in ended or account security changed');
      }

      let result;
      try {
        result = oidc.resolveAccount(claims, { adminOnly });
      } catch (err) {
        return fail(req, reply, err.code ?? 'failed', `${err.message} (sub ${claims.sub}, email ${claims.email ?? '-'})`);
      }
      const { user, linked, created } = result;
      const actor = { account: user, ip: req.ip };
      if (created) audit(actor, null, 'sso_account_created', { email: user.email, issuer: claims.iss });
      if (linked) audit(actor, null, 'sso_account_linked', { email: user.email, issuer: claims.iss });

      // The panel's own 2FA still applies, unless the provider confirmed MFA.
      const idpMfa = config.oidc.trustIdpMfa && oidc.idpUsedMfa(claims);
      if (!idpMfa && (user.totp_enabled || user.totp_required)) {
        const stage = user.totp_enabled ? 'verify' : 'setup';
        const token = pendingToken(user, stage);
        reply.setCookie(pendingCookie, token, cookieOpts(300));
        return continueTo(reply, '/?sso=2fa');
      }

      const session = issueSession(user.id, SESSION_HOURS * 3600, { version: user.security_version }).token;
      req.account = user;
      audit(req, null, adminOnly ? 'admin_login' : 'login', { sso: true, idpMfa: oidc.idpUsedMfa(claims) });
      reply.clearCookie(pendingCookie, { path: '/' }).setCookie(cookieName, session, cookieOpts(SESSION_HOURS * 3600));
      return continueTo(reply, '/');
    });
  }

  // ---- Passkeys: sign-in ----------------------------------------------------------
  const keyBody = { type: 'string', minLength: 20, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' };

  app.post('/api/auth/passkey/options', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } },
    async (req) => passkeys.authenticationOptions(scope, req));

  // Signature-based, so nothing to guess: a looser limit than for passwords.
  app.post('/api/auth/passkey/verify', {
    config: { rateLimit: { max: 30, timeWindow: '1 minute' } },
    schema: { body: { type: 'object', required: ['key', 'response'], properties: { key: keyBody, response: { type: 'object' } } } },
  }, async (req, reply) => {
    let user;
    try {
      user = await passkeys.finishAuthentication(req.body.key, req.body.response, scope);
    } catch (err) {
      audit(req, null, adminOnly ? 'admin_login_failed' : 'login_failed', { passkey: true, reason: err.message });
      throw err;
    }
    const current = findUserById.get(user.id);
    if (!current || current.deleting || current.security_version !== user.security_version) {
      return reply.code(401).send({ error: 'This passkey was not accepted. Use a passkey registered for this panel.' });
    }
    user = current;
    if (adminOnly && !user.is_admin) {
      audit({ account: user, ip: req.ip }, null, 'admin_login_failed', { passkey: true, reason: 'not an administrator' });
      return reply.code(401).send({ error: 'This passkey was not accepted. Use a passkey registered for this panel.' });
    }
    // Passkeys always require biometrics or a PIN on the device: that's two factors,
    // so the TOTP step (and a "2FA required" setting) is satisfied.
    return startSession(req, reply, user, 'passkey');
  });

  // ---- Own account: passkeys -----------------------------------------------------------
  // Adding a passkey needs a recent sign-in (or the password), so a stolen session
  // can't quietly register the attacker's passkey.
  const RECENT_SIGN_IN_S = 15 * 60;

  app.get('/api/account/passkeys', { preHandler: app.authenticate }, async (req) => ({
    available: passkeys.relyingParty(scope, req).usable,
    passkeys: passkeys.listPasskeys(req.account.id),
  }));

  app.post('/api/account/passkeys/options', {
    preHandler: app.authenticate,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { body: { type: 'object', properties: { password: { type: 'string', maxLength: 200 } } } },
  }, async (req, reply) => {
    const recent = req.user.iat && Date.now() / 1000 - req.user.iat < RECENT_SIGN_IN_S;
    if (!recent) {
      const ok = req.body?.password
        && await bcrypt.compare(req.body.password, db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.account.id).password_hash);
      if (securityVersion(req.account.id) !== req.user.sv
          || !sessionIsValid(req.sessionId, req.account.id, scope, req.user.sv)) return expired(reply);
      if (!ok) {
        return reply.code(403).send({
          error: req.body?.password ? 'The password is not correct' : 'Confirm with your password to add a passkey',
          needPassword: true,
        });
      }
    }
    return passkeys.registrationOptions(scope, req, req.account);
  });

  app.post('/api/account/passkeys', {
    preHandler: app.authenticate,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: {
      body: {
        type: 'object',
        required: ['key', 'response'],
        properties: { key: keyBody, response: { type: 'object' }, name: { type: 'string', maxLength: 60 } },
      },
    },
  }, async (req, reply) => {
    const added = await passkeys.finishRegistration(req.account, req.body.key, req.body.response, req.body.name,
      { scope, sessionId: req.sessionId, securityVersion: req.user.sv });
    const account = findUserById.get(req.account.id);
    if (!account || account.deleting || (adminOnly && !account.is_admin)
        || account.security_version !== req.user.sv + 1) return expired(reply);
    audit(req, null, 'passkey_added', { name: added.name, synced: added.synced });
    rotateSession(req, reply, req.account.id);
    return reply.code(201).send(added);
  });

  app.patch('/api/account/passkeys/:id', {
    preHandler: app.authenticate,
    schema: { body: { type: 'object', required: ['name'], properties: { name: { type: 'string', maxLength: 60 } } } },
  }, async (req) => {
    passkeys.renamePasskey(req.account.id, req.params.id, req.body.name);
    return { ok: true };
  });

  app.delete('/api/account/passkeys/:id', { preHandler: app.authenticate }, async (req, reply) => {
    passkeys.deletePasskey(req.account.id, req.params.id);
    audit(req, null, 'passkey_removed');
    rotateSession(req, reply, req.account.id);
    return reply.code(204).send();
  });

  // ---- Own account: manage 2FA ------------------------------------------------
  app.get('/api/account/2fa', { preHandler: app.authenticate }, async (req) => totp.twoFactorState(req.account.id));

  app.post('/api/account/2fa/setup', { preHandler: app.authenticate }, async (req, reply) => {
    if (totp.twoFactorState(req.account.id).enabled) return reply.code(409).send({ error: 'Two-factor authentication is already on' });
    const setup = await totp.beginSetup(req.account.id, req.user.sv);
    if (securityVersion(req.account.id) !== req.user.sv
        || !sessionIsValid(req.sessionId, req.account.id, scope, req.user.sv)) return expired(reply);
    return setup;
  });

  app.post('/api/account/2fa/activate', {
    preHandler: app.authenticate,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { body: { type: 'object', required: ['code'], properties: { code: { type: 'string', maxLength: 10 } } } },
  }, async (req, reply) => {
    const codes = totp.activate(req.account.id, String(req.body.code).replace(/\s/g, ''), req.user.sv);
    if (!codes) return reply.code(400).send({ error: 'That code is not correct. Enter the 6-digit code your app shows now.' });
    audit(req, null, 'twofa_enabled');
    rotateSession(req, reply, req.account.id);
    return { recoveryCodes: codes };
  });

  const codeBody = { body: { type: 'object', required: ['code'], properties: { code: { type: 'string', maxLength: 20 } } } };

  app.post('/api/account/2fa/disable', {
    preHandler: app.authenticate, config: { rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: codeBody,
  }, async (req, reply) => {
    const state = totp.twoFactorState(req.account.id);
    if (state.required) return reply.code(403).send({ error: 'Your provider requires two-factor authentication for your account' });
    if (!totp.verify(req.account.id, req.body.code)) return reply.code(400).send({ error: 'That code is not correct' });
    if (!totp.reset(req.account.id, req.user.sv)) return expired(reply);
    audit(req, null, 'twofa_disabled');
    rotateSession(req, reply, req.account.id);
    return { enabled: false };
  });

  app.post('/api/account/2fa/recovery-codes', {
    preHandler: app.authenticate, config: { rateLimit: { max: 10, timeWindow: '1 minute' } }, schema: codeBody,
  }, async (req, reply) => {
    if (!totp.verify(req.account.id, req.body.code)) return reply.code(400).send({ error: 'That code is not correct' });
    audit(req, null, 'twofa_recovery_codes');
    const recoveryCodes = totp.newRecoveryCodesFor(req.account.id, req.user.sv);
    if (!recoveryCodes) return expired(reply);
    rotateSession(req, reply, req.account.id);
    return { recoveryCodes };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    // Revoke only the session named by this browser's cookie; other sessions stay.
    // jwtVerify accepts a bearer token before falling back to the cookie.
    const raw = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? req.cookies[cookieName];
    if (raw) {
      try {
        const claim = app.jwt.verify(raw);
        if (claim.scope === scope && typeof claim.sid === 'string') {
          revokeSession(claim.sid, claim.sub, scope);
        }
      } catch { /* already invalid or expired */ }
    }
    revokePending(req);
    try {
      const tx = app.jwt.verify(req.cookies[`${cookieName}_oidc`] ?? '');
      if (tx.scope === `${scope}:oidc`) takeAuthTransaction(tx.txid, scope);
    } catch { /* missing, invalid or expired */ }
    reply.clearCookie(`${cookieName}_oidc`, { path: '/api/auth' });
    return reply.clearCookie(cookieName, { path: '/' }).clearCookie(pendingCookie, { path: '/' }).code(204).send();
  });

  app.get('/api/auth/me', { preHandler: app.authenticate }, async (req) => ({
    id: req.account.id,
    email: req.account.email,
    isAdmin: !!req.account.is_admin,
  }));
}

export default fp(authPlugin);
