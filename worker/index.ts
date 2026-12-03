import { neon } from '@neondatabase/serverless';
import { createClient } from '@supabase/supabase-js';

// Port of api/projects.ts (Vercel Node function) to a Cloudflare Worker.
// Business logic, status codes and messages are intentionally unchanged.

interface Env {
  ASSETS: Fetcher;
  DATABASE_URL?: string;
  SUPABASE_URL?: string;
  SUPABASE_PUBLISHABLE_KEY?: string;
}

const UUID = /^[0-9a-f-]{36}$/i;

const respond = (status: number, body?: unknown, extra: Record<string, string> = {}) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: {
      'Cache-Control': 'no-store',
      ...(body === undefined ? {} : { 'Content-Type': 'application/json; charset=utf-8' }),
      ...extra,
    },
  });

const jsonError = (status: number, message: string) => respond(status, { error: message });

async function projects(req: Request, env: Env): Promise<Response> {
  if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'PATCH') {
    return respond(405, undefined, { Allow: 'GET, POST, PATCH' });
  }
  const databaseUrl = env.DATABASE_URL;
  const supabaseUrl = env.SUPABASE_URL;
  const supabaseKey = env.SUPABASE_PUBLISHABLE_KEY;
  if (!databaseUrl || !supabaseUrl || !supabaseKey) return jsonError(503, 'Project storage is not configured');
  const token = /^Bearer (.+)$/i.exec(req.headers.get('authorization') ?? '')?.[1];
  if (!token) return jsonError(401, 'Sign in to access your projects');

  const url = new URL(req.url);
  // Vercel parsed JSON bodies automatically; mirror that and reject malformed JSON.
  let body: Record<string, unknown> = {};
  if (req.method !== 'GET' && (req.headers.get('content-type') ?? '').includes('application/json')) {
    try {
      const parsed = await req.json();
      if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
    } catch {
      return jsonError(400, 'Invalid JSON body');
    }
  }

  try {
    // getUser verifies the token with Supabase Auth; never trust client-supplied user IDs.
    const auth = createClient(supabaseUrl, supabaseKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await auth.auth.getUser(token);
    if (error || !data.user) return jsonError(401, 'Invalid session');
    const userId = data.user.id;
    const sql = neon(databaseUrl);
    const orgId = String(req.method === 'GET' ? url.searchParams.get('orgId') ?? '' : body.orgId ?? '');
    if (!UUID.test(orgId)) return jsonError(400, 'Valid organization ID required');
    // Supabase membership is authoritative while Auth remains in Supabase.
    // Do not grant access on the strength of a stale Neon membership alone.
    const scopedAuth = createClient(supabaseUrl, supabaseKey, {
      global: { headers: { Authorization: `Bearer ${token}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: member, error: memberError } = await scopedAuth
      .from('tabula_memberships')
      .select('role, tabula_organizations(id, name, slug, plan, trial_ends_at)')
      .eq('org_id', orgId)
      .eq('user_id', userId)
      .maybeSingle();
    if (memberError) return jsonError(503, 'Unable to verify organization membership');
    if (!member) return jsonError(403, 'No access to this organization');
    const organization = member.tabula_organizations as unknown as {
      id: string; name: string; slug: string; plan: string; trial_ends_at: string | null;
    } | null;
    if (!organization || organization.id !== orgId) return jsonError(403, 'Organization not found');
    if (!['owner', 'admin', 'member'].includes(member.role)) return jsonError(403, 'Invalid membership role');
    // Idempotent, verified provisioning. The legacy organization ID remains the
    // canonical ID; no frontend-supplied name, role or ownership is trusted.
    await sql`
      INSERT INTO organizations (id, legacy_supabase_id, name, slug, plan, trial_ends_at)
      VALUES (${orgId}::uuid, ${orgId}::uuid, ${organization.name}, ${organization.slug},
              ${organization.plan}, ${organization.trial_ends_at}::timestamptz)
      ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, plan = EXCLUDED.plan,
        trial_ends_at = EXCLUDED.trial_ends_at`;
    await sql`
      INSERT INTO memberships (organization_id, user_id, role)
      VALUES (${orgId}::uuid, ${userId}::uuid, ${member.role})
      ON CONFLICT (organization_id, user_id) DO UPDATE SET role = EXCLUDED.role`;

    if (req.method === 'GET') {
      const projectId = String(url.searchParams.get('projectId') ?? '');
      if (projectId) {
        if (!UUID.test(projectId)) return jsonError(400, 'Invalid project ID');
        const rows = await sql`SELECT id, name, document, revision, updated_at AS "updatedAt" FROM projects WHERE id = ${projectId}::uuid AND organization_id = ${orgId}::uuid LIMIT 1`;
        if (!rows.length) return jsonError(404, 'Project not found');
        return respond(200, { project: rows[0] });
      }
      const rows = await sql`SELECT id, name, revision, updated_at AS "updatedAt" FROM projects WHERE organization_id = ${orgId}::uuid ORDER BY updated_at DESC LIMIT 100`;
      return respond(200, { projects: rows });
    }

    const name = String(body.name ?? 'Untitled Project').trim().slice(0, 120);
    const document = body.document;
    if (!name || !document || typeof document !== 'object' || Array.isArray(document)) {
      return jsonError(400, 'Project name and document object required');
    }
    if (JSON.stringify(document).length > 1_000_000) return jsonError(413, 'Project document exceeds size limit');

    if (req.method === 'PATCH') {
      const projectId = String(body.projectId ?? '');
      const expectedRevision = body.expectedRevision;
      if (!UUID.test(projectId) || !Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 1) {
        return jsonError(400, 'Project ID and expected revision are required');
      }
      // This statement atomically updates the document and records its revision.
      // A stale browser session cannot silently overwrite a newer revision.
      const updated = await sql`
        WITH changed AS (
          UPDATE projects
          SET document = ${JSON.stringify(document)}::jsonb, name = ${name},
              revision = revision + 1, updated_at = now()
          WHERE id = ${projectId}::uuid AND organization_id = ${orgId}::uuid
            AND revision = ${expectedRevision}
          RETURNING id, name, revision, document, updated_at
        ), history AS (
          INSERT INTO project_versions(project_id, revision, document, saved_by)
          SELECT id, revision, document, ${userId}::uuid FROM changed
          RETURNING id
        )
        SELECT changed.id, changed.name, changed.revision, changed.updated_at AS "updatedAt"
        FROM changed JOIN history ON TRUE`;
      if (!updated.length) return jsonError(409, 'Revision conflict or project not found; reload before saving');
      return respond(200, { project: updated[0] });
    }

    const projectId = crypto.randomUUID();
    const created = await sql`
      WITH inserted AS (
        INSERT INTO projects (id, organization_id, name, document, created_by)
        VALUES (${projectId}::uuid, ${orgId}::uuid, ${name}, ${JSON.stringify(document)}::jsonb, ${userId}::uuid)
        RETURNING id, name, revision, document
      ), history AS (
        INSERT INTO project_versions(project_id, revision, document, saved_by)
        SELECT id, revision, document, ${userId}::uuid FROM inserted RETURNING id
      )
      SELECT inserted.id, inserted.name, inserted.revision FROM inserted JOIN history ON TRUE`;
    return respond(201, { project: created[0] });
  } catch {
    return jsonError(500, 'Unable to access project storage');
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(req.url);
    // Only /api/* is routed here (assets.run_worker_first); everything else is served as static assets.
    if (pathname === '/api/projects' || pathname === '/api/projects/') return projects(req, env);
    // Vercel returned 404 for unknown /api routes (including /api/subscribe and /api/reminders,
    // which have no handler in this repo). Keep that behaviour rather than falling into the SPA.
    if (pathname === '/api' || pathname.startsWith('/api/')) return respond(404, { error: 'Not found' });
    const res = await env.ASSETS.fetch(req);
    // Hashed build output under /assets/ must 404 when missing (as on Vercel). Without this the SPA
    // fallback would answer a stale chunk request with index.html and a 200.
    if (pathname.startsWith('/assets/') && (res.headers.get('content-type') ?? '').startsWith('text/html')
        && !pathname.endsWith('.html')) {
      return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    return res;
  },
} satisfies ExportedHandler<Env>;
