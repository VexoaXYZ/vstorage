import { BUCKET_PREFIX, UserError } from "./state";

const API = process.env.VSTORAGE_API ?? "https://api.cloudflare.com/client/v4";
const DAY = 86_400;
export const TRASH_DAYS = 30;

interface Envelope<T> {
  success: boolean;
  errors?: { code: number; message: string }[];
  result: T;
  result_info?: { cursor?: string };
}

export class Cloudflare {
  constructor(
    private accountId: string,
    private token: string,
  ) {}

  private async request<T>(method: string, path: string, body?: unknown): Promise<Envelope<T>> {
    const response = await fetch(API + path, {
      method,
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = (await response.json().catch(() => undefined)) as Envelope<T> | undefined;
    if (!response.ok || !data?.success) {
      const reason = data?.errors?.map((e) => e.message).join("; ") || `HTTP ${response.status}`;
      throw new UserError(`Cloudflare refused ${method} ${path.split("?")[0]}: ${reason}`);
    }
    return data;
  }

  /** The key can reach every bucket in the account, so only ever touch our own. */
  private bucketPath(bucket: string): string {
    if (!bucket.startsWith(BUCKET_PREFIX)) throw new Error(`Refusing to touch bucket ${bucket}`);
    return `/accounts/${this.accountId}/r2/buckets/${bucket}`;
  }

  /** Returns the token id, which doubles as the S3 access key id. */
  async verifyToken(): Promise<string> {
    let failure: unknown;
    for (const path of [`/accounts/${this.accountId}/tokens/verify`, "/user/tokens/verify"]) {
      try {
        return (await this.request<{ id: string }>("GET", path)).result.id;
      } catch (error) {
        failure = error;
      }
    }
    throw failure;
  }

  async listBuckets(): Promise<string[]> {
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const query = new URLSearchParams({ name_contains: BUCKET_PREFIX, per_page: "1000" });
      if (cursor) query.set("cursor", cursor);
      const page = await this.request<{ buckets: { name: string }[] }>(
        "GET",
        `/accounts/${this.accountId}/r2/buckets?${query}`,
      );
      names.push(...page.result.buckets.map((b) => b.name));
      cursor = page.result_info?.cursor;
    } while (cursor);
    return names.filter((name) => name.startsWith(BUCKET_PREFIX));
  }

  async createBucket(bucket: string, archive: boolean): Promise<void> {
    this.bucketPath(bucket);
    await this.request("POST", `/accounts/${this.accountId}/r2/buckets`, {
      name: bucket,
      storageClass: archive ? "InfrequentAccess" : "Standard",
    });
  }

  /** Replaces all rules, so it repeats R2's default multipart cleanup. */
  async setLifecycle(bucket: string): Promise<void> {
    await this.request("PUT", `${this.bucketPath(bucket)}/lifecycle`, {
      rules: [
        {
          id: "Empty trash",
          enabled: true,
          conditions: { prefix: "trash/" },
          deleteObjectsTransition: { condition: { type: "Age", maxAge: TRASH_DAYS * DAY } },
        },
        {
          id: "Abort unfinished uploads",
          enabled: true,
          conditions: { prefix: "" },
          abortMultipartUploadsTransition: { condition: { type: "Age", maxAge: 7 * DAY } },
        },
      ],
    });
  }

  /** Cloudflare itself refuses to delete a bucket that still holds files. */
  async deleteBucket(bucket: string): Promise<void> {
    await this.request("DELETE", this.bucketPath(bucket));
  }
}
