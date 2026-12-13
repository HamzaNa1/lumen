import type { Schema } from "effect";

export interface Settings<A> {
  readonly current: A;
  set(value: A): void;
  saved(): Promise<boolean>;
}

export type OpenSettings = <A>(options: {
  readonly path: string;
  readonly schema: Schema.Decoder<A, never>;
  readonly defaults: () => A;
  readonly name: string;
}) => Promise<Settings<A>>;
