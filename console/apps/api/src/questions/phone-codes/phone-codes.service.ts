import { ConflictException, ForbiddenException, GoneException, Injectable, Logger, NotFoundException } from '@nestjs/common';

import { PatService } from '@marinoscar/platform-api/identity';

import { PrismaService } from '../../prisma/prisma.service';
import { QuestionsService, type QuestionActor } from '../questions.service';
import { PHONE_CODE_WINDOW_MS, phoneSmsChannel, siteNames, withinPhoneWindow, type PendingPhoneCode } from './phone-codes.contract';

/** A paired phone as the API returns it: never its token. */
export interface PhoneDeviceView {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
}

/** What `POST /api/phone-codes/answers` returns: which question was answered and for which site. Never the code. */
export interface PhoneAnswerView {
  questionId: string;
  site: string;
  answered: true;
}

const notPaired = () =>
  new ForbiddenException({ message: 'This credential is not a phone that may answer codes from text messages. Turn it on in the Hexactra Android app.', details: { reason: 'phone_not_paired' } });

/**
 * Text-message sign-in codes through the Android app (E59.4, #1295; console docs/phone-codes.md).
 *
 * - A phone is a `phone_code_devices` row bound to the personal access token the paired app holds: the owner's own act in the app. Only
 *   that token reads the pending code questions or answers one; any other credential of the owner (a CLI token, the web) is refused.
 * - The pending list names the site and when it was asked, nothing else (no prompt, no page, no goal).
 * - An answer is bound to one question of its owner, for the site that question was asked for (the server's record, from the browser),
 *   within 10 minutes of the asking, once: a second code for the same question is refused even if the first one was wrong.
 * - The code goes to the question broker on the `phone_sms.<site>` channel, which forwards it to the fabric (single use) and never stores
 *   it: the row records `valueWithheld`. The code is never logged here.
 */
@Injectable()
export class PhoneCodesService {
  private readonly log = new Logger(PhoneCodesService.name);

  /** The wall clock; tests replace it. */
  clock: () => Date = () => new Date();

  constructor(
    private readonly prisma: PrismaService,
    private readonly questions: QuestionsService,
    private readonly pats: PatService,
  ) {}

  /** Registers the paired app's token as the owner's phone (idempotent for the same token). */
  async register(userId: string, tokenId: string | null, label: string): Promise<PhoneDeviceView> {
    if (!tokenId) throw new ForbiddenException({ message: 'A phone registers itself with the personal access token it was paired with.', details: { reason: 'phone_token_required' } });
    const existing = await this.prisma.phoneCodeDevice.findUnique({ where: { tokenId } });
    if (existing && existing.userId !== userId) throw notPaired();
    const row = existing
      ? await this.prisma.phoneCodeDevice.update({ where: { id: existing.id }, data: { label } })
      : await this.prisma.phoneCodeDevice.create({ data: { userId, tokenId, label } });
    this.log.log(`phone ${row.id}: may answer code questions of user ${userId} from text messages`);
    return view(row);
  }

  /** The owner's phones (never a token). */
  async list(userId: string): Promise<PhoneDeviceView[]> {
    const rows = await this.prisma.phoneCodeDevice.findMany({ where: { userId }, orderBy: { createdAt: 'asc' } });
    return rows.map(view);
  }

  /**
   * Removes one of the owner's phones: it answers nothing from now on, and its personal access token is revoked, as the phone's own
   * "Turn off" does (#1458), so a phone removed from the console keeps no access to the account. Another user's id is a 404.
   */
  async remove(userId: string, id: string): Promise<void> {
    const row = await this.prisma.phoneCodeDevice.findFirst({ where: { id, userId }, select: { tokenId: true } });
    const gone = await this.prisma.phoneCodeDevice.deleteMany({ where: { id, userId } });
    if (!row || gone.count === 0) throw new NotFoundException({ message: 'Phone not found', details: { reason: 'phone_not_found' } });
    this.log.log(`phone ${id}: removed; it answers no code question any more`);
    try {
      await this.pats.revokeToken(userId, row.tokenId);
    } catch (error) {
      // Already revoked (the phone's own Turn off revokes it too) or deleted: nothing left to stop.
      this.log.log(`phone ${id}: its token was not revoked here (${error instanceof Error ? error.constructor.name : 'error'})`);
    }
  }

  private async device(userId: string, tokenId: string | null): Promise<{ id: string }> {
    if (!tokenId) throw notPaired();
    const row = await this.prisma.phoneCodeDevice.findUnique({ where: { tokenId }, select: { id: true, userId: true } });
    if (!row || row.userId !== userId) throw notPaired();
    return { id: row.id };
  }

  /** The owner's code questions a phone may answer now: pending, asked within 10 minutes, not answered by a phone yet. */
  async pending(userId: string, tokenId: string | null): Promise<PendingPhoneCode[]> {
    await this.device(userId, tokenId);
    const now = this.clock();
    const rows = await this.prisma.phoneCodeAsk.findMany({
      where: {
        userId,
        answeredAt: null,
        createdAt: { gte: new Date(now.getTime() - PHONE_CODE_WINDOW_MS) },
        question: { ownerUserId: userId, status: 'pending', kind: 'code', input: 'secret', expiresAt: { gt: now } },
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });
    return rows.map((r) => ({ questionId: r.questionId, site: r.site, names: siteNames(r.site), askedAt: r.createdAt.toISOString() }));
  }

  /** Answers one code question with a code the phone took out of a text message. */
  async answer(actor: QuestionActor, tokenId: string | null, body: { questionId: string; site: string; code: string }): Promise<PhoneAnswerView> {
    const device = await this.device(actor.id, tokenId);
    const now = this.clock();
    const ask = await this.prisma.phoneCodeAsk.findFirst({
      where: { questionId: body.questionId, userId: actor.id },
      include: { question: { select: { status: true, kind: true, input: true, ownerUserId: true } } },
    });
    // A question that was not asked for a phone (no site recorded), or another owner's: nothing to answer.
    if (!ask || ask.question.ownerUserId !== actor.id || ask.question.kind !== 'code' || ask.question.input !== 'secret') {
      throw new NotFoundException({ message: 'No code question of yours waits for this phone', details: { reason: 'question_not_found' } });
    }
    if (ask.site !== body.site) throw new ConflictException({ message: `This question asks for a code from ${ask.site}`, details: { reason: 'site_mismatch' } });
    if (!withinPhoneWindow(ask.createdAt, now)) throw new GoneException({ message: 'This question was asked more than 10 minutes ago: answer it in the Inbox', details: { reason: 'phone_window_passed' } });
    if (ask.answeredAt || ask.question.status !== 'pending') throw new ConflictException({ message: 'This question was already answered', details: { reason: 'already_answered' } });
    // One code per question: the claim is taken before the answer and kept whatever happens next.
    const claimed = await this.prisma.phoneCodeAsk.updateMany({ where: { questionId: ask.questionId, answeredAt: null }, data: { answeredAt: now, deviceId: device.id } });
    if (claimed.count === 0) throw new ConflictException({ message: 'This question was already answered', details: { reason: 'already_answered' } });
    await this.questions.answer(actor, ask.questionId, { outcome: 'completed', value: body.code }, { channel: phoneSmsChannel(ask.site) });
    await this.prisma.phoneCodeDevice.update({ where: { id: device.id }, data: { lastUsedAt: now } }).catch(() => undefined);
    this.log.log(`question ${ask.questionId}: answered from the owner's phone (a text message from ${ask.site})`);
    return { questionId: ask.questionId, site: ask.site, answered: true };
  }
}

function view(r: { id: string; label: string; createdAt: Date; lastUsedAt: Date | null }): PhoneDeviceView {
  return { id: r.id, label: r.label, createdAt: r.createdAt.toISOString(), lastUsedAt: r.lastUsedAt?.toISOString() ?? null };
}
