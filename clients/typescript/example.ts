import { createLyricsFlipClient } from './src';

export async function play(email: string, password: string): Promise<string> {
  const api = createLyricsFlipClient({ baseUrl: 'https://api.example.com' });
  const login = await api.login({ email, password });
  if (!login.data) throw new Error('Login failed');

  const accessToken = login.data.accessToken;

  const lyric = await api.getRandomLyric(undefined, accessToken);
  if (!lyric.data) throw new Error('Could not fetch a lyric');

  const round = await api.createRound(
    { lyricId: lyric.data.id },
    accessToken,
  );
  if (!round.data) throw new Error('Could not create a round');

  const roundId = round.data.id;

  const hint = await api.getRoundHint(roundId, accessToken);
  if (!hint.data) throw new Error('Could not fetch a hint');

  const guess = await api.submitGuess(
    roundId,
    { guess: hint.data.hintSnippet },
    accessToken,
  );
  if (!guess.data) throw new Error('Could not submit a guess');

  const score = await api.getRoundScore(roundId, accessToken);
  if (!score.data) throw new Error('Could not fetch a score');

  return `${lyric.data.lyricSnippet} (score: ${score.data.score})`;
}