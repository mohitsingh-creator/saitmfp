// Vercel Function: shared saved details backed by Supabase.
// Supabase service-role credentials stay on the server in Vercel environment variables.
const TABLES = {
  subjects: "subjects",
  teachers: "teachers",
  students: "students"
};

function headers() {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  return {
    apikey: key,
    Authorization: "Bearer " + key,
    "Content-Type": "application/json"
  };
}

function mapRow(kind, row) {
  if (kind === "subjects") return {
    id: row.id, name: row.name || row.subject_name || "",
    code: row.code || row.course_code || "", short: row.short || ""
  };
  if (kind === "teachers") return {
    id: row.id, name: row.name || row.teacher_name || "",
    designation: row.designation || ""
  };
  return {
    id: row.id, name: row.name || row.student_name || "",
    roll: row.roll || row.roll_number || "",
    semSection: row.semSection || [row.semester, row.section].filter(Boolean).join(" ")
  };
}

function makeRow(kind, item) {
  if (kind === "subjects") return {
    name: item.name, subject_name: item.name,
    code: item.code, course_code: item.code, short: item.short || null
  };
  if (kind === "teachers") return {
    name: item.name, teacher_name: item.name,
    designation: item.designation || null
  };
  return {
    name: item.name, student_name: item.name,
    roll: item.roll || null, roll_number: item.roll || null,
    semSection: item.semSection || null
  };
}

async function supabase(path, options = {}) {
  const base = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) throw new Error("Supabase server settings are missing in Vercel.");
  const response = await fetch(base.replace(/\/$/, "") + "/rest/v1/" + path, {
    ...options,
    headers: { ...headers(), ...(options.headers || {}) }
  });
  const raw = await response.text();
  let data = null;
  try { data = raw ? JSON.parse(raw) : null; } catch (_) { data = raw; }
  if (!response.ok) {
    const message = data && data.message ? data.message : "Supabase request failed (" + response.status + ")";
    throw new Error(message);
  }
  return data;
}

function sameRecord(kind, a, b) {
  const eq = (x, y) => String(x || "").trim().toLowerCase() === String(y || "").trim().toLowerCase();
  if (kind === "subjects") return eq(a.code, b.code) || eq(a.name, b.name);
  if (kind === "teachers") return eq(a.name, b.name);
  return eq(a.name, b.name) && eq(a.roll, b.roll);
}

module.exports = async function (req, res) {
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, x-admin-pin",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Content-Type": "application/json"
  };
  Object.entries(cors).forEach(([key, value]) => res.setHeader(key, value));
  const reply = (statusCode, body) => {
    if (statusCode === 204) return res.status(204).end();
    return res.status(statusCode).json(body);
  };

  if (req.method === "OPTIONS") return reply(204, null);

  try {
    if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
      return reply(500, { error: "Supabase server settings are missing in Vercel." });
    }

    if (req.method === "GET") {
      const output = {};
      // Student records are browser-local and must never be returned by this shared endpoint.
      for (const kind of ["subjects", "teachers"]) {
        const rows = await supabase(TABLES[kind] + "?select=*&order=created_at.desc");
        output[kind] = (rows || []).map(row => mapRow(kind, row));
      }
      output.students = [];
      const requests = await supabase("delete_requests?select=*&order=created_at.desc");
      output.deleteRequests = (requests || []).filter(request => request.kind !== "students");
      const saveRequests = await supabase("save_requests?select=*&status=eq.pending&order=created_at.desc");
      output.saveRequests = saveRequests || [];
      return reply(200, output);
    }

    const body = req.body && typeof req.body === "object" ? req.body : (req.body ? JSON.parse(req.body) : {});
    const kind = body.kind;

    if (req.method === "POST" && body.action === "request_delete") {
      if (kind === "students") return reply(403, { error: "Student details are stored only in the current browser." });
      if (!TABLES[kind] || !body.id || !body.item) return reply(400, { error: "Invalid deletion request." });
      const existing = await supabase("delete_requests?select=id&status=eq.pending&kind=eq." + encodeURIComponent(kind) + "&record_id=eq." + encodeURIComponent(body.id));
      if (existing && existing.length) return reply(409, { error: "A deletion request already exists for this record." });
      const inserted = await supabase("delete_requests?select=*", {
        method: "POST", headers: { Prefer: "return=representation" },
        body: JSON.stringify({ kind: kind, record_id: String(body.id), record_snapshot: body.item, status: "pending" })
      });
      return reply(200, { request: inserted[0] });
    }

    if (req.method === "PATCH" && body.action === "resolve_delete_request") {
      const expectedPin = process.env.SAVED_DETAILS_ADMIN_PIN;
      const suppliedPin = req.headers && req.headers["x-admin-pin"];
      if (!expectedPin) return reply(503, { error: "Admin PIN is not configured in Vercel yet." });
      if (!suppliedPin || suppliedPin !== expectedPin) return reply(403, { error: "Incorrect admin PIN." });
      if (!body.requestId || !["approve", "reject"].includes(body.decision)) return reply(400, { error: "Invalid request decision." });
      const found = await supabase("delete_requests?select=*&id=eq." + encodeURIComponent(body.requestId));
      const request = found && found[0];
      if (!request) return reply(404, { error: "Deletion request not found." });
      if (request.status !== "pending") return reply(409, { error: "This request has already been handled." });
      if (body.decision === "approve") {
        if (!TABLES[request.kind]) return reply(400, { error: "Invalid record type in request." });
        await supabase(TABLES[request.kind] + "?id=eq." + encodeURIComponent(request.record_id), { method: "DELETE" });
      }
      await supabase("delete_requests?id=eq." + encodeURIComponent(body.requestId), { method: "DELETE" });
      return reply(200, { resolved: true, decision: body.decision });
    }

    if (!TABLES[kind]) return reply(400, { error: "Invalid record type." });
    if (kind === "students") return reply(403, { error: "Student details are stored only in the current browser." });

    if (req.method === "POST") {
      if (!body.item || !body.item.name) return reply(400, { error: "A record name is required." });
      const existingRows = await supabase("save_requests?select=record_snapshot&status=eq.pending&kind=eq." + encodeURIComponent(kind));
      const pending = (existingRows || []).some(request => request.record_snapshot && sameRecord(kind, request.record_snapshot, body.item));
      if (pending) return reply(409, { error: "This detail is already waiting for admin approval." });
      const inserted = await supabase("save_requests?select=*", {
        method: "POST", headers: { Prefer: "return=representation" },
        body: JSON.stringify({ kind: kind, record_snapshot: body.item, status: "pending" })
      });
      return reply(200, { request: inserted[0], pending: true });
    }

    if (req.method === "PATCH" && body.action === "resolve_save_request") {
      const expectedPin = process.env.SAVED_DETAILS_ADMIN_PIN;
      const suppliedPin = req.headers && req.headers["x-admin-pin"];
      if (!expectedPin) return reply(503, { error: "Admin PIN is not configured in Vercel yet." });
      if (!suppliedPin || suppliedPin !== expectedPin) return reply(403, { error: "Incorrect admin PIN." });
      if (!body.requestId || !["approve", "reject"].includes(body.decision)) return reply(400, { error: "Invalid save request decision." });
      const found = await supabase("save_requests?select=*&id=eq." + encodeURIComponent(body.requestId));
      const request = found && found[0];
      if (!request) return reply(404, { error: "Save request not found." });
      if (request.status !== "pending") return reply(409, { error: "This request has already been handled." });
      if (body.decision === "approve") {
        if (!["subjects", "teachers"].includes(request.kind)) return reply(400, { error: "Invalid shared record type." });
        const rows = await supabase(TABLES[request.kind] + "?select=*", { method: "GET" });
        const existing = (rows || []).map(row => mapRow(request.kind, row)).find(row => sameRecord(request.kind, row, request.record_snapshot));
        const payload = makeRow(request.kind, request.record_snapshot);
        if (existing) {
          await supabase(TABLES[request.kind] + "?id=eq." + encodeURIComponent(existing.id), {
            method: "PATCH", body: JSON.stringify(payload)
          });
        } else {
          await supabase(TABLES[request.kind], { method: "POST", body: JSON.stringify(payload) });
        }
      }
      await supabase("save_requests?id=eq." + encodeURIComponent(body.requestId), { method: "DELETE" });
      return reply(200, { resolved: true, decision: body.decision });
    }

    if (req.method === "DELETE") {
      const expectedPin = process.env.SAVED_DETAILS_ADMIN_PIN;
      const suppliedPin = req.headers && req.headers["x-admin-pin"];
      if (!expectedPin) return reply(503, { error: "Admin PIN is not configured in Vercel yet." });
      if (!suppliedPin || suppliedPin !== expectedPin) return reply(403, { error: "Incorrect admin PIN." });
      if (!body.id) return reply(400, { error: "Record ID is required." });
      await supabase(TABLES[kind] + "?id=eq." + encodeURIComponent(body.id), { method: "DELETE" });
      return reply(200, { deleted: true });
    }

    return reply(405, { error: "Method not allowed." });
  } catch (error) {
    return reply(500, { error: error.message || "Unexpected server error." });
  }
};
