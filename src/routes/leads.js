const express = require("express");
module.exports = (supabase, wake = () => {}) => {
  const router = express.Router();
  const { phone: normalize } = require("../security");

  // GET /api/leads — list all leads with nurture progress
  router.get("/", async (req, res) => {
    try {
      const { status, review, page = 1, limit = 50 } = req.query;
      if (review && !["held", "rejected", "approved", "legacy"].includes(review)) return res.sendStatus(400);
      if (
        !Number.isSafeInteger(+page) ||
        +page < 1 ||
        !Number.isSafeInteger(+limit) ||
        +limit < 1 ||
        +limit > 100
      )
        return res.sendStatus(400);
      const offset = (Number(page) - 1) * Number(limit);

      let query = supabase
        .from("leads")
        .select("*, nurture_log(*), inbound_messages(*)", { count: "exact" })
        .order("created_at", { ascending: false })
        .range(offset, offset + Number(limit) - 1);

      if (status) query = query.eq("status", status);
      if (review) query = query.eq("review_state", review);

      const { data, error, count } = await query;
      if (error) throw error;

      res.json({
        leads: data,
        total: count,
        page: Number(page),
        limit: Number(limit),
      });
    } catch (err) {
      res.status(500).json({ error: "Request failed" });
    }
  });

  // GET /api/leads/:id — single lead with full history
  router.get("/:id", async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("leads")
        .select("*, nurture_log(*), inbound_messages(*)")
        .eq("id", req.params.id)
        .single();

      if (error) return res.status(404).json({ error: "Lead not found" });
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: "Request failed" });
    }
  });

  // POST /api/leads — manually add a lead
  router.post("/", async (req, res) => {
    try {
      const { name, email, service_type, message, source } = req.body;
      const phone = normalize(req.body.phone || "");
      if (req.body.phone && !phone) return res.sendStatus(400);

      if (!name || (!email && !phone)) {
        return res
          .status(400)
          .json({ error: "Name and email or phone are required" });
      }

      const { data, error } = await supabase
        .from("leads")
        .insert({
          name,
          email,
          phone,
          service_type,
          message,
          source: source || "manual",
        })
        .select()
        .single();

      if (error) throw error;
      res.status(201).json(data);
    } catch (err) {
      res.status(500).json({ error: "Request failed" });
    }
  });

  // Authenticated, same-origin lead review. The RPC decides whether email can be queued.
  router.patch("/:id/review", async (req, res) => {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)
      || !["approve", "reject"].includes(req.body.decision)) return res.sendStatus(400);
    try {
      const { data, error } = await supabase.rpc("review_estimate", {
        target: req.params.id, decision: req.body.decision,
      });
      if (error) throw error;
      if (data !== true) return res.sendStatus(409);
      res.json({ success: true });
      setImmediate(wake);
    } catch {
      res.status(503).json({error: "Review could not be confirmed"});
    }
  });

  // PATCH /api/leads/:id/takeover — resume or pause automation
  router.patch("/:id/takeover", async (req, res) => {
    try {
      const { owner_takeover } = req.body;

      const { data, error } = await supabase
        .from("leads")
        .update({ owner_takeover: Boolean(owner_takeover) })
        .eq("id", req.params.id)
        .select()
        .single();

      if (error) throw error;
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: "Request failed" });
    }
  });

  // PATCH /api/leads/:id/status — update lead status
  router.patch("/:id/status", async (req, res) => {
    try {
      const { status } = req.body;
      const valid = ["active", "completed", "unqualified"];

      if (!valid.includes(status)) {
        return res
          .status(400)
          .json({ error: `Status must be one of: ${valid.join(", ")}` });
      }

      const { data, error } = await supabase
        .from("leads")
        .update({ status })
        .eq("id", req.params.id)
        .select()
        .single();

      if (error) throw error;
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: "Request failed" });
    }
  });

  // PATCH /api/leads/:id/notes — save notes for a lead
  router.patch("/:id/notes", async (req, res) => {
    try {
      const { notes } = req.body;

      const { data, error } = await supabase
        .from("leads")
        .update({ notes })
        .eq("id", req.params.id)
        .select()
        .single();

      if (error) throw error;
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: "Request failed" });
    }
  });

  // DELETE /api/leads/:id — delete a lead and all related records
  router.delete("/:id", async (req, res) => {
    try {
      const { error } = await supabase
        .from("leads")
        .delete()
        .eq("id", req.params.id);

      if (error) throw error;
      res.json({ success: true });
    } catch (err) {
      res.status(500).json({ error: "Request failed" });
    }
  });

  // GET /api/settings — get AI tone settings
  router.get("/settings/ai", async (req, res) => {
    try {
      const { data, error } = await supabase
        .from("ai_settings")
        .select("*")
        .eq("id", 1)
        .maybeSingle();

      if (error) throw error;
      res.json(data || {});
    } catch (err) {
      res.status(500).json({ error: "Request failed" });
    }
  });

  // PATCH /api/settings — update AI tone settings
  router.patch("/settings/ai", async (req, res) => {
    try {
      const { tone, extra_context, sms_signature } = req.body;

      const { data, error } = await supabase
        .from("ai_settings")
        .upsert({
          id: 1,
          tone,
          extra_context,
          sms_signature,
          updated_at: new Date().toISOString(),
        })
        .select()
        .single();

      if (error) throw error;
      res.json(data);
    } catch (err) {
      res.status(500).json({ error: "Request failed" });
    }
  });

  return router;
};
