export {
  authenticateRequest,
  buildPairingUrls,
  clearSessionCookieHeader,
  discoverCompanionHosts,
  generateCompanionToken,
  loadOrCreateCompanionToken,
  parseCookies,
  rotateCompanionToken,
  sessionCookieHeader,
  tokenMatches,
  type AuthResult,
} from './auth';
export { encodeQr, formatInfoBits, qrSvg, rsRemainder, versionInfoBits, type QrMatrix } from './qr';
export { CompanionServer, type CompanionServerOptions } from './server';
