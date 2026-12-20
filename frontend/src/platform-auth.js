import { OidcClient, WebStorageStateStore } from 'oidc-client-ts';

export const platformEnabled = Boolean(import.meta.env.VITE_WALLET_IDENTITY_ISSUER ||
  import.meta.env.VITE_WALLET_IDENTITY_CLIENT_ID || import.meta.env.VITE_WALLET_IDENTITY_RESOURCE);
export const callbackPath = '/auth/callback';

export function platformClient() {
  const authority = import.meta.env.VITE_WALLET_IDENTITY_ISSUER;
  const clientId = import.meta.env.VITE_WALLET_IDENTITY_CLIENT_ID;
  const resource = import.meta.env.VITE_WALLET_IDENTITY_RESOURCE;
  if (!authority || !clientId || !resource || new URL(authority).protocol !== 'https:' ||
      new URL(resource).protocol !== 'https:') {
    throw new Error('VELOOP sign-in configuration is incomplete.');
  }
  return new OidcClient({
    authority, client_id: clientId, redirect_uri: location.origin + callbackPath,
    response_type: 'code', scope: 'openid wallet:read', resource, loadUserInfo: false,
    stateStore: new WebStorageStateStore({ store: sessionStorage, prefix: 'veloop-oidc.' }),
  });
}
