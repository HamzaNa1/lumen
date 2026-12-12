import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { encode } from "./encode";
import type { Server } from "./server";

export async function musicLibrary(server: Server, token: string) {
  const library = await server.library(token, "music", []);
  const folder = join(library.path, "Lake Avenue", "Daylight");
  await mkdir(folder, { recursive: true });
  for (const [index, title] of ["Slow Motion", "After Rain", "Coastline"].entries())
    await encode(
      [
        "-f",
        "lavfi",
        "-i",
        "anullsrc=r=44100:cl=stereo",
        "-t",
        "30",
        "-metadata",
        `track=${index + 1}/3`,
      ],
      join(folder, `${title}.mp3`),
    );
  await server.scan(token, library.id);
  return library;
}
