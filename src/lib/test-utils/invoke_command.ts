// @ts-expect-error internal API
import { with_request_store } from '@sveltejs/kit/internal/server';

/** Runs `fn` with the request state that SvelteKit gives to a remote function call. */
function withRemoteRequest<TResult>(method: 'GET' | 'POST', fn: () => TResult): TResult {
  return with_request_store(
    {
      event: {
        request: new Request('http://localhost/_remote', { method }),
        cookies: {
          set: () => {},
          delete: () => {},
        },
      } as never,
      state: {
        remote: {
          data: null,
          implicit: null,
          explicit: null,
        },
        is_in_remote_function: false,
        is_in_remote_query: false,
      } as never,
    },
    fn
  );
}

export async function invokeCommand<TArg, TResult>(
  fn: ((arg: TArg) => Promise<TResult>) | (() => Promise<TResult>),
  arg?: TArg
): Promise<TResult> {
  return withRemoteRequest('POST', () => fn(arg as TArg));
}

export async function invokeQuery<TArg, TResult>(
  fn: ((arg: TArg) => Promise<TResult>) | (() => Promise<TResult>),
  arg?: TArg
): Promise<TResult> {
  // Await inside the store: query resources are lazy, and batched queries read the
  // request store only when the result is first awaited.
  return withRemoteRequest('GET', async () => await fn(arg as TArg));
}
