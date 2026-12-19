import { serveVideo } from "@/server/video/service";
import { toErrorResponse } from "@/server/weibo/http";
import { getServerSession } from "@/server/weibo/session";

export const dynamic = "force-dynamic";

async function serve(request: Request) {
  try {
    return await serveVideo(request, getServerSession());
  } catch (error) {
    return toErrorResponse(error);
  }
}

export { serve as GET, serve as HEAD };
