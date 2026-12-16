import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthService } from '../services/authService.js';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-revocation-32chars';

test('AuthService.generateToken embeds tokenVersion and verifyToken decodes it', () => {
  const token0 = AuthService.generateToken({
    id: 'user-1',
    email: 'dev2@zunme.ai',
    name: 'Dev Two',
    role: 'USER',
    token_version: 0
  });
  const decoded0 = AuthService.verifyToken(token0);
  assert.ok(decoded0);
  assert.equal(decoded0.tokenVersion, 0);

  const token3 = AuthService.generateToken({
    id: 'user-1',
    email: 'dev2@zunme.ai',
    name: 'Dev Two',
    role: 'USER',
    token_version: 3
  });
  const decoded3 = AuthService.verifyToken(token3);
  assert.ok(decoded3);
  assert.equal(decoded3.tokenVersion, 3);
});

test('Token version mismatch simulates immediate 401 revocation after logout-all', () => {
  const issuedToken = AuthService.generateToken({
    id: 'user-1',
    email: 'dev2@zunme.ai',
    name: 'Dev Two',
    role: 'USER',
    token_version: 0
  });
  const decoded = AuthService.verifyToken(issuedToken);
  const dbTokenVersionAfterLogoutAll = 1;

  assert.notEqual(decoded.tokenVersion, dbTokenVersionAfterLogoutAll);
});
