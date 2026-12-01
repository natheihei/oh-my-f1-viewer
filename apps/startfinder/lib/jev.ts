/**
 * Jev, TypeSafe's judgment model (https://docs.typesafe.ai), through TypeSafe's own SDK: one request holds a state,
 * which may include pictures, and closed questions about it. It writes no text. The two kinds asked here are a
 * yes/no (`noul`) and a pick from options (`choice`).
 *
 * What is added here is the count of what a run has cost.
 */
import crypto from 'node:crypto';
import {
  image,
  TypeSafeClient,
  type BoxCoordinates,
  type BoxQuestion,
  type BoxResponse,
  type ChoiceQuestion,
  type ChoiceResponse,
  type JsonValue,
  type NoulQuestion,
  type NoulResponse,
} from '@typesafe-ai/sdk';

export type { BoxCoordinates, JsonValue };

export const JEV_MODEL = 'jev-latest';
/** Dollars per input token: $42 per billion. Output is free. */
export const JEV_USD_PER_TOKEN = 42 / 1e9;
/** A request with eight whole frames takes a while to send: how long one attempt may take, in milliseconds. */
const TIMEOUT_MS = 120_000;

export type Question = NoulQuestion | ChoiceQuestion | BoxQuestion;
export type Answer = NoulResponse | ChoiceResponse | BoxResponse;

/** What some requests have cost. */
export interface Spent {
  requests: number;
  inputTokens: number;
  usd: number;
}

export interface JevReply {
  /** Which request of the run this answers, counting from 1. */
  n: number;
  model: string;
  answers: Record<string, Answer>;
  inputTokens: number;
  usd: number;
  ms: number;
}

/** A picture of a request: put `ref` wherever the picture belongs in the state or a question. */
export interface Picture {
  ref: string;
  jpeg: Buffer;
  /** For the record of a run: the video second it is of, where it was written, where the whole frame was, and the crop region. */
  time?: number;
  file?: string;
  full?: string;
  box?: BoxCoordinates | null;
}

/** One request and its answer, whole: what a run's trace keeps. */
export interface Exchange {
  state: JsonValue;
  questions: Record<string, Question>;
  pictures: Picture[];
  reply: JevReply;
}

/** A reference for one picture in one request: long enough to match nothing else in it. */
export function pictureRef(): string {
  return `picture-${crypto.randomUUID()}`;
}

export const choiceOf = (a: Answer | undefined): ChoiceResponse | null => (a?.type === 'choice' ? a : null);
export const noulOf = (a: Answer | undefined): number | null => (a?.type === 'noul' ? a.noul : null);
export const boxOf = (a: Answer | undefined): BoxResponse | null => (a?.type === 'box' ? a : null);

export interface JevOptions {
  apiKey: string;
  model?: string;
  /** Instead of the network, for tests. */
  fetch?: typeof fetch;
  /** Hears every request with its answer. */
  onExchange?: (exchange: Exchange) => void;
}

export class Jev {
  /** What this run has spent. */
  spent: Spent = { requests: 0, inputTokens: 0, usd: 0 };
  private readonly client: TypeSafeClient;

  constructor(private readonly options: JevOptions) {
    this.client = new TypeSafeClient({
      apiKey: options.apiKey,
      defaultModel: options.model ?? JEV_MODEL,
      timeout: TIMEOUT_MS,
      retry: { maxRetries: 4 },
      // Pictures are behind this header while TypeSafe calls them not production-ready.
      defaultHeaders: { 'TypeSafe-Danger-Zone-Images': 'true' },
      // A stand-in for the network reads the body as it is.
      ...(options.fetch ? { fetch: options.fetch as never, compression: false as const } : {}),
    });
  }

  async ask(state: JsonValue, questions: Record<string, Question>, pictures: Picture[] = []): Promise<JevReply> {
    const started = Date.now();
    const result = await this.client.systemOne({
      state: state as never,
      questions,
      ...(pictures.length ? { assets: Object.fromEntries(pictures.map((p) => [p.ref, image(p.jpeg)])) } : {}),
    });
    const inputTokens = Number(result.usage?.input_tokens) || 0;
    const reply: JevReply = { n: this.spent.requests + 1, model: result.model, answers: result.answers as Record<string, Answer>, inputTokens, usd: inputTokens * JEV_USD_PER_TOKEN, ms: Date.now() - started };
    this.spent = { requests: this.spent.requests + 1, inputTokens: this.spent.inputTokens + inputTokens, usd: (this.spent.inputTokens + inputTokens) * JEV_USD_PER_TOKEN };
    this.options.onExchange?.({ state, questions, pictures, reply });
    return reply;
  }
}
