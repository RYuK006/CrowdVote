import { createClient, SupabaseClient } from "@supabase/supabase-js";
import * as fs from "fs";
import * as path from "path";
import dotenv from "dotenv";

dotenv.config();

const supabaseUrl =
  process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || "";
const supabaseKey =
  process.env.SUPABASE_SERVICE_ROLE_KEY ||
  process.env.SUPABASE_ANON_KEY ||
  process.env.VITE_SUPABASE_ANON_KEY ||
  "";

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseKey);

export const supabaseAdmin: SupabaseClient | null = isSupabaseConfigured
  ? createClient(supabaseUrl, supabaseKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    })
  : null;

if (supabaseAdmin) {
  console.log("⚡ Supabase PostgreSQL Admin client connected (0 Firestore reads mode)");
} else {
  console.warn(
    "⚠️ SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set — API serving read-only local JSON fallback until configured."
  );
}

let cachedFallbackPolls: any[] | null = null;

/**
 * Loads local JSON polls strictly as an offline/unconfigured emergency fallback.
 * Never touches Cloud Firestore.
 */
export function getLocalFallbackPolls(): any[] {
  if (cachedFallbackPolls) return cachedFallbackPolls;
  const merged = new Map<string, any>();
  const files = [
    path.join(process.cwd(), "server", "data", "reddit_polls_300.json"),
    path.join(process.cwd(), "server", "data", "polls.json"),
  ];
  for (const file of files) {
    if (fs.existsSync(file)) {
      try {
        const arr = JSON.parse(fs.readFileSync(file, "utf8"));
        if (Array.isArray(arr)) {
          for (const item of arr) {
            if (item?.id) merged.set(item.id, item);
          }
        }
      } catch {
        // ignore parse issue
      }
    }
  }
  cachedFallbackPolls = Array.from(merged.values());
  return cachedFallbackPolls;
}
