import createClient, { type ClientOptions } from 'openapi-fetch';
import type { paths } from './schema';

export type { components, operations, paths } from './schema';

type JsonBody<T> = T extends { content: { 'application/json': infer B } } ? B : never;

export type LoginRequest = JsonBody<
  NonNullable<paths['/api/v1/auth/login']['post']['requestBody']>
>;
export type LoginResponse = paths['/api/v1/auth/login']['post']['responses'][200]['content']['application/json'];

export type RandomLyricQuery = paths['/api/v1/game/lyric']['get']['parameters']['query'];
export type RandomLyricResponse = paths['/api/v1/game/lyric']['get']['responses'][200]['content']['application/json'];

export type RoundResponse = paths['/api/v1/game/round']['get']['responses'][200]['content']['application/json'];

export type HintRequest = JsonBody<
  NonNullable<paths['/api/v1/game/hint']['post']['requestBody']>
>;
export type HintResponse = paths['/api/v1/game/hint']['post']['responses'][200]['content']['application/json'];

export type GuessRequest = JsonBody<
  NonNullable<paths['/api/v1/game/guess']['post']['requestBody']>
>;
export type GuessResponse = paths['/api/v1/game/guess']['post']['responses'][200]['content']['application/json'];

export type ScoreResponse = paths['/api/v1/game/score']['get']['responses'][200]['content']['application/json'];

function authHeaders(accessToken?: string) {
  return accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined;
}

export function createLyricsFlipClient(options: ClientOptions) {
  const client = createClient<paths>(options);

  return {
    client,
    login: (body: LoginRequest) => client.POST('/api/v1/auth/login', { body }),
    getRandomLyric: (query?: RandomLyricQuery, accessToken?: string) =>
      client.GET('/api/v1/game/lyric', {
        params: { query },
        headers: authHeaders(accessToken),
      }),
    getRound: (accessToken?: string) =>
      client.GET('/api/v1/game/round', {
        headers: authHeaders(accessToken),
      }),
    getHint: (body: HintRequest, accessToken?: string) =>
      client.POST('/api/v1/game/hint', {
        body,
        headers: authHeaders(accessToken),
      }),
    submitGuess: (body: GuessRequest, accessToken?: string) =>
      client.POST('/api/v1/game/guess', {
        body,
        headers: authHeaders(accessToken),
      }),
    getScore: (accessToken?: string) =>
      client.GET('/api/v1/game/score', {
        headers: authHeaders(accessToken),
      }),
  };
}