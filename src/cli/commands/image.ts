import fs from "node:fs";
import { resolveImageUrl } from "@/domain/im/message";
import { expectNoExtraPositionals, parseCommandArgs, requireStringOption } from "../args";
import { connectToDesktop } from "../client";
import { shouldRenderJson, writeJson, type CliContext } from "../context";
import { EXIT_SUCCESS, RequestFailedError, UsageError } from "../errors";
import { IMAGE_HELP, IMAGE_USAGE } from "../help";

/** Attachment fids are opaque alphanumeric tokens; anything else is a typo, not a fid. */
const FID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.\-]{0,255}$/;

export async function runImage(context: CliContext, argv: string[]): Promise<number> {
  const parsed = parseCommandArgs(argv, { out: { type: "string" } }, IMAGE_USAGE);
  if (parsed.helpRequested) {
    context.stdout(IMAGE_HELP);
    return EXIT_SUCCESS;
  }
  expectNoExtraPositionals(parsed.positionals, 1, IMAGE_USAGE);

  const target = parsed.positionals[0];
  if (target === undefined || target.trim().length === 0) {
    throw new UsageError("an image fid or https URL is required", IMAGE_USAGE);
  }
  const outputPath = requireStringOption(parsed.values, "out");
  if (outputPath === undefined || outputPath.trim().length === 0) {
    throw new UsageError("--out <file> is required", IMAGE_USAGE);
  }

  const imageUrl = resolveTargetUrl(target.trim());

  const { client } = await connectToDesktop(context, parsed.global.server);

  const response = await client.getBinary("/api/avatar", { url: imageUrl });

  try {
    fs.writeFileSync(outputPath, response.body);
  } catch (error: unknown) {
    const reason = (error as NodeJS.ErrnoException).code ?? "E_WRITE";
    throw new RequestFailedError(
      "Could not write the image to '" + outputPath + "' (" + reason + ")"
    );
  }

  const report = {
    ok: true as const,
    url: imageUrl,
    out: outputPath,
    bytes: response.body.length,
    contentType: response.contentType || null,
  };
  if (shouldRenderJson(context, parsed.global)) {
    writeJson(context, report);
  } else {
    context.stdout(
      "Saved " + String(report.bytes) + " bytes to " + outputPath + "\n"
    );
  }
  return EXIT_SUCCESS;
}

/**
 * A bare fid is expanded with the same rule as the UI (`resolveImageUrl`), so the CLI and
 * the app always ask the proxy for the identical URL. The proxy validator only accepts
 * `upload.api.weibo.com/2/mss/msget` and `*.sinaimg.cn`, which this URL satisfies.
 */
function resolveTargetUrl(target: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(target);
    } catch {
      throw new UsageError("'" + target + "' is not a valid URL", IMAGE_USAGE);
    }
    if (parsedUrl.protocol !== "https:") {
      throw new UsageError("only https image URLs can be downloaded", IMAGE_USAGE);
    }
    return parsedUrl.toString();
  }

  if (!FID_PATTERN.test(target)) {
    throw new UsageError(
      "'" + target + "' is neither an https URL nor a valid attachment fid",
      IMAGE_USAGE
    );
  }
  const expandedUrl = resolveImageUrl({ fids: [target] });
  if (expandedUrl === undefined) {
    throw new UsageError("could not build an image URL for fid '" + target + "'", IMAGE_USAGE);
  }
  return expandedUrl;
}
