import { Router, type Request } from "express";
import type { Db } from "@paperclipai/db";
import { canvasAddSchema, canvasCreateSchema, canvasSaveSchema } from "@paperclipai/shared";
import { z } from "zod";
import { badRequest } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { canvasService } from "../services/canvases.js";
import { assertBoard, assertCompanyAccess, getActorInfo } from "./authz.js";

function scope(req: Request) {
  const result = z.uuid().safeParse(req.params.companyId);
  if (!result.success) throw badRequest("Invalid company ID");
  assertCompanyAccess(req, result.data);
  return result.data;
}

function canvasId(req: Request) {
  const result = z.uuid().safeParse(req.params.canvasId);
  if (!result.success) throw badRequest("Invalid canvas ID");
  return result.data;
}

export function canvasRoutes(db: Db) {
  const router = Router();
  const canvases = canvasService(db);

  router.get("/companies/:companyId/canvases", async (req, res) => { res.json(await canvases.list(scope(req))); });
  router.post("/companies/:companyId/canvases", validate(canvasCreateSchema), async (req, res) => {
    res.status(201).json(await canvases.create(scope(req), req.body.title, getActorInfo(req)));
  });
  router.get("/companies/:companyId/canvases/:canvasId", async (req, res) => {
    const companyId = scope(req);
    const id = canvasId(req);
    res.json(req.query.format === "text" ? await canvases.getText(companyId, id) : await canvases.get(companyId, id));
  });
  router.patch("/companies/:companyId/canvases/:canvasId", validate(canvasSaveSchema), async (req, res) => {
    const companyId = scope(req);
    assertBoard(req);
    res.json(await canvases.save(companyId, canvasId(req), req.body, getActorInfo(req)));
  });
  router.post("/companies/:companyId/canvases/:canvasId/add", validate(canvasAddSchema), async (req, res) => {
    res.status(201).json(await canvases.add(scope(req), canvasId(req), req.body, getActorInfo(req)));
  });

  return router;
}
