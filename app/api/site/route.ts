import { NextResponse } from "next/server";
import { jsonError } from "@/lib/api-errors";
import { readSiteContent, writeSiteContentFromAdmin } from "@/lib/site-content";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const noStore = "no-store, no-cache, must-revalidate, max-age=0";

export async function GET(request: Request) {
  const content = await readSiteContent();
  const publicCatalog = !new URL(request.url).search && !request.headers.has("authorization");
  return NextResponse.json(content, {
    headers: {
      "Cache-Control": noStore,
      ...(publicCatalog ? { "Vercel-CDN-Cache-Control": "public, s-maxage=20, must-revalidate" } : {})
    }
  });
}

export async function PUT(request: Request) {
  try {
    const content = await request.json();
    return NextResponse.json(await writeSiteContentFromAdmin(content), {
      headers: { "Cache-Control": noStore }
    });
  } catch (error) {
    return jsonError(error);
  }
}
