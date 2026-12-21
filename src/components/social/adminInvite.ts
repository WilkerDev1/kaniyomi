import { hostOf, log } from '@/lib/diagnostics';
import { SocialApiError, getServerUrl, getSession } from '@/lib/socialClient';

/** `GET /api/admin/invite-code`: the code new people need to create an account. Admins only. */
export async function fetchInviteCode(): Promise<string> {
  const token = getSession()?.token;
  if (!token) throw new SocialApiError('Inicia sesión para ver el código.', { status: 401 });
  const failed = (error: SocialApiError) => {
    log.error('network', 'server.request_failed', `GET /api/admin/invite-code: ${error.message}`, { op: 'GET /api/admin/invite-code', 'url.host': hostOf(getServerUrl()), 'http.status_code': error.status }, error);
    return error;
  };
  let res: Response;
  try {
    res = await fetch(`${getServerUrl()}/api/admin/invite-code`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(12_000),
    });
  } catch (cause) {
    throw failed(new SocialApiError('El servidor no responde. Comprueba tu conexión.', { offline: true, cause }));
  }
  const body = (await res.json().catch(() => null)) as { inviteCode?: string } | null;
  if (!res.ok || !body?.inviteCode) {
    throw failed(new SocialApiError(res.status === 403 ? 'Solo los administradores pueden invitar.' : 'El servidor no devolvió ningún código.', { status: res.status }));
  }
  return body.inviteCode;
}
