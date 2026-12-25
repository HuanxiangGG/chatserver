import { Router } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma, requireAuth, requireAdmin, validate, HttpError, asyncRoute, consumeLimit } from './context.js';
import { sendAttachment } from './attachment-storage.js';

const router = Router();
router.use('/admin/chat', requireAuth, requireAdmin, (_req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  next();
});
const id = z.string().trim().min(1).max(100);
const query = z.object({
  q: z.string().trim().max(120).default('').refine(v => !v || v.length >= 2),
  sender: z.string().trim().max(80).default(''),
  conversationId: z.string().trim().max(100).default(''),
  type: z.enum(['ALL', 'DIRECT', 'GROUP', 'CHANNEL', 'TICKET']).default('ALL'),
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
  before: id.optional(),
  limit: z.coerce.number().int().min(1).max(50).default(30),
});
const userSelect = { id: true, username: true, displayName: true, avatarUrl: true, role: true } as const;
const select = {
  id: true, conversationId: true, content: true, createdAt: true, editedAt: true, retractedAt: true,
  sender: { select: userSelect },
  guestTicket: { select: { id: true, guestName: true } },
  attachments: { select: { id: true, filename: true, mimeType: true, size: true } },
  replyTo: { select: { id: true, content: true, retractedAt: true } },
  conversation: { select: {
    id: true, type: true, name: true,
    members: { take: 4, select: { user: { select: userSelect } } },
    channel: { select: { server: { select: { id: true, name: true } } } },
    ticket: { select: { id: true, number: true, subject: true, server: { select: { id: true, name: true } } } },
  } },
} as const;

router.get('/admin/chat/messages', asyncRoute(async (req, res) => {
  await consumeLimit(`admin-chat:${req.user.id}`, 120, 60);
  const data = validate(query, req.query);
  if (data.from && data.to && new Date(data.from).getTime() > new Date(data.to).getTime()) throw new HttpError(400, '结束时间不能早于开始时间');
  const where: Prisma.MessageWhereInput = {
    ...(data.q ? { content: { contains: data.q, mode: 'insensitive' } } : {}),
    ...(data.conversationId ? { conversationId: data.conversationId } : {}),
    ...(data.type !== 'ALL' ? { conversation: { type: data.type } } : {}),
    ...(data.sender ? { OR: [
      { sender: { username: { contains: data.sender, mode: 'insensitive' } } },
      { sender: { displayName: { contains: data.sender, mode: 'insensitive' } } },
      { guestTicket: { guestName: { contains: data.sender, mode: 'insensitive' } } },
    ] } : {}),
    ...(data.from || data.to ? { createdAt: {
      ...(data.from ? { gte: new Date(data.from) } : {}),
      ...(data.to ? { lte: new Date(data.to) } : {}),
    } } : {}),
  };
  if (data.before) {
    const cursor = await prisma.message.findFirst({ where: { AND: [where, { id: data.before }] }, select: { id: true, createdAt: true } });
    if (!cursor) throw new HttpError(400, '无效的历史消息游标');
    where.AND = [{ OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] }];
  }
  const rows = await prisma.$transaction(async tx => {
    const messages = await tx.message.findMany({ where, select, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: data.limit + 1 });
    await tx.adminAction.create({ data: {
      actorId: req.user.id, action: 'CHAT_REVIEW', targetId: data.conversationId || 'ALL',
      reason: 'Administrator chat review',
      metadata: { type: data.type, keywordFilter: !!data.q, senderFilter: !!data.sender, from: data.from ?? null, to: data.to ?? null,
        messageIds: messages.slice(0, data.limit).map(m => m.id), before: data.before ?? null },
    } });
    return messages;
  });
  const page = rows.slice(0, data.limit);
  res.json({
    messages: page.map(m => ({ ...m,
      content: m.retractedAt ? '' : m.content,
      attachments: m.retractedAt ? [] : m.attachments,
      replyTo: m.replyTo ? { ...m.replyTo, content: m.replyTo.retractedAt ? '' : m.replyTo.content } : null,
    })),
    nextCursor: rows.length > data.limit ? page.at(-1)!.id : null,
  });
}));
router.get('/admin/chat/attachments/:id', asyncRoute(async (req, res) => {
  await consumeLimit(`admin-file:${req.user.id}`, 180, 60);
  const attachmentId = validate(id, req.params.id);
  const attachment = await prisma.messageAttachment.findUnique({ where: { id: attachmentId }, include: { message: { select: { id: true, conversationId: true, retractedAt: true } } } });
  if (!attachment?.message || attachment.message.retractedAt) throw new HttpError(404, '文件不存在');
  await prisma.adminAction.create({ data: { actorId: req.user.id, action: 'CHAT_ATTACHMENT_REVIEW', targetId: attachment.id,
    reason: 'Administrator attachment review', metadata: { messageId: attachment.message.id, conversationId: attachment.message.conversationId } } });
  sendAttachment(res, attachment);
}));
export default router;
