import { NextRequest, NextResponse } from "next/server";
import { ensureSeed } from "@/lib/lihum";
import {
  findProjectById,
  addProjectPhotos,
  updateProjectSync,
  type NewPhotoInput,
} from "@/lib/queries";
import { syncVisitorPhotosToDrive } from "@/lib/drive-sync";

// POST /api/projects/:id/visitor-upload
//
// "Upload Mandiri" — visitors upload photos directly to a galeri (no login
// required). Photos are inserted DIRECTLY into the Photo table so they
// appear immediately in the galeri — no admin review needed.
//
// INSTANT DRIVE SYNC: right after the photos are stored, this route queues a
// background task (Cloudflare waitUntil) that uploads the new visitor photos
// to the gallery's Drive folder immediately — no more waiting for the 5-min
// auto-sync or an admin pressing "Sync Sekarang".
//
// Rate limited: max photos per request (from global camera config).
// Photos are expected to be pre-resized client-side (max 1600px, JPEG 0.82).

const MAX_BYTES_PER_PHOTO = 6 * 1024 * 1024; // 6MB base64 (≈4.5MB raw)

// ── Best-effort in-memory rate limiter (per uploader IP) ──
const ipBuckets = new Map<string, { count: number; resetAt: number }>();
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX = 15;

function checkRateLimit(ip: string): { allowed: boolean; remaining: number } {
  const now = Date.now();
  const bucket = ipBuckets.get(ip);
  if (!bucket || bucket.resetAt < now) {
    ipBuckets.set(ip, { count: 0, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return { allowed: true, remaining: RATE_LIMIT_MAX };
  }
  if (bucket.count >= RATE_LIMIT_MAX) return { allowed: false, remaining: 0 };
  return { allowed: true, remaining: RATE_LIMIT_MAX - bucket.count };
}

function incrementRateLimit(ip: string, by: number) {
  const now = Date.now();
  const bucket = ipBuckets.get(ip);
  if (!bucket || bucket.resetAt < now) {
    ipBuckets.set(ip, { count: by, resetAt: now + RATE_LIMIT_WINDOW_MS });
  } else {
    bucket.count += by;
  }
}

function getClientIp(req: NextRequest): string {
  return (
    req.headers.get("cf-connecting-ip") ||
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip") ||
    "unknown"
  );
}

interface IncomingPhoto {
  base64Data: string;
  mimeType: string;
  fileName: string;
}

// GET /api/projects/:id/visitor-upload
// Returns whether visitor upload is enabled + gallery name (public, no auth).
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  await ensureSeed();
  const { id } = await params;
  const project = await findProjectById(id);
  if (!project) {
    return NextResponse.json({ error: "Galeri tidak ditemukan." }, { status: 404 });
  }
  return NextResponse.json({
    id: project.id,
    name: project.name,
    allowVisitorUpload: !!project.allowVisitorUpload,
  });
}

// POST /api/projects/:id/visitor-upload
// Public endpoint — visitors submit photos (base64, pre-resized client-side).
// Photos go DIRECTLY into the Photo table — no admin review, no pending.
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  await ensureSeed();
  const { id } = await params;
  const project = await findProjectById(id);

  if (!project) {
    return NextResponse.json({ error: "Galeri tidak ditemukan." }, { status: 404 });
  }
  if (!project.allowVisitorUpload) {
    return NextResponse.json(
      { error: "Galeri ini tidak mengizinkan upload dari pengunjung." },
      { status: 403 }
    );
  }

  const clientIp = getClientIp(req);
  const body = await req.json().catch(() => null);
  if (!body || !Array.isArray(body.photos)) {
    return NextResponse.json({ error: "Format request tidak valid." }, { status: 400 });
  }
  const photos = body.photos as IncomingPhoto[];

  if (photos.length === 0) {
    return NextResponse.json({ error: "Tidak ada foto untuk diupload." }, { status: 400 });
  }

  // Validate each photo
  for (let i = 0; i < photos.length; i++) {
    const p = photos[i];
    if (!p.base64Data || !p.mimeType || !p.fileName) {
      return NextResponse.json(
        { error: `Foto ke-${i + 1} tidak lengkap (base64Data/mimeType/fileName wajib).` },
        { status: 400 }
      );
    }
    if (!p.mimeType.startsWith("image/")) {
      return NextResponse.json(
        { error: `Foto ke-${i + 1} bukan file gambar.` },
        { status: 400 }
      );
    }
    const approxBytes = Math.ceil((p.base64Data.length * 3) / 4);
    if (approxBytes > MAX_BYTES_PER_PHOTO) {
      return NextResponse.json(
        { error: `Foto "${p.fileName}" terlalu besar (maks ${MAX_BYTES_PER_PHOTO / (1024 * 1024)}MB).` },
        { status: 413 }
      );
    }
  }

  // Rate limit check
  const rl = checkRateLimit(clientIp);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: "Anda telah mencapai batas upload. Silakan coba lagi beberapa menit lagi." },
      { status: 429 }
    );
  }
  incrementRateLimit(clientIp, photos.length);

  const galleryName = project.name;

  // Convert incoming photos to NewPhotoInput format — insert directly into
  // the Photo table so they appear immediately in the galeri.
  // CRITICAL: store the base64 data in visitorData column so the photo
  // can be served via /api/visitor-photo?id=PHOTO_ID. Without this, the
  // photo has no thumbnailLink (empty) and can't be displayed.
  const photoInputs: NewPhotoInput[] = photos.map((photo, i) => {
    const ext = photo.fileName.match(/\.([^.]+)$/)?.[1] || "jpg";
    const cleanName = `${galleryName} - visitor-${Date.now()}-${i + 1}.${ext}`;
    const approxBytes = Math.ceil((photo.base64Data.length * 3) / 4);
    const sizeFormatted = approxBytes > 1048576
      ? (approxBytes / 1048576).toFixed(1) + " MB"
      : Math.ceil(approxBytes / 1024) + " KB";
    const now = new Date().toISOString().split("T")[0];

    // Use a unique ID based on timestamp + random to avoid collision
    const photoId = `visitor_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 10)}`;

    // Reconstruct the full data URL from the base64 payload.
    // This is stored in the DB and served via /api/visitor-photo endpoint.
    const dataUrl = `data:${photo.mimeType};base64,${photo.base64Data}`;

    return {
      id: photoId,
      name: cleanName,
      mimeType: photo.mimeType,
      thumbnailLink: "", // no Drive thumbnail — served via visitor-photo endpoint
      webContentLink: "", // no Drive download — served via visitor-photo endpoint
      size: sizeFormatted,
      createdTime: now,
      modifiedTime: now,
      visitorData: dataUrl,
    };
  });

  try {
    // Insert photos directly into Photo table — they appear in galeri immediately
    await addProjectPhotos(id, photoInputs);

    // Update photoCount on the project
    const newCount = project.photoCount + photoInputs.length;
    await updateProjectSync(id, newCount, new Date().toISOString());

    // ── INSTANT Drive sync ──
    // Queue a background task that uploads the freshly uploaded visitor photos
    // to the gallery's Drive folder right away (uses the admin refresh token
    // stored in D1). The HTTP response is NOT delayed — the upload happens
    // after the response is sent via Cloudflare's waitUntil.
    // Limit 5 keeps the Worker within its CPU/wall-time budget; any backlog
    // beyond that is drained by the next upload or an admin-triggered sync.
    let driveSyncQueued = false;
    try {
      const mod: any = await import("@opennextjs/cloudflare");
      const cfCtx = mod.getCloudflareContext?.();
      const waitUntil = cfCtx?.ctx?.waitUntil;
      if (typeof waitUntil === "function") {
        waitUntil(
          syncVisitorPhotosToDrive(5)
            .then((r) =>
              console.log(
                `[DriveSync] Instant sync after visitor upload: synced=${r.synced} failed=${r.failed} remaining=${r.remaining}`
              )
            )
            .catch((e) =>
              console.error(`[DriveSync] Instant sync failed: ${e?.message || e}`)
            )
        );
        driveSyncQueued = true;
      }
    } catch (e: any) {
      // Not running on Cloudflare (local dev) or context unavailable.
      console.warn(
        `[DriveSync] Instant sync not queued (${e?.message || e}) — will run on next scheduled sync.`
      );
    }

    return NextResponse.json({
      success: true,
      uploaded: photoInputs.length,
      failed: 0,
      driveSyncQueued,
      message: `${photoInputs.length} foto berhasil diupload! Foto sudah tampil di galeri.`,
    });
  } catch (err: any) {
    return NextResponse.json(
      { error: err?.message?.slice(0, 120) || "Gagal menyimpan foto." },
      { status: 500 }
    );
  }
}