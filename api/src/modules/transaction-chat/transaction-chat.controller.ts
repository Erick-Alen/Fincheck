import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpException,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  ValidationPipe,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiProduces,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { ActiveUserId } from 'src/shared/decorators/ActiveUserId';
import { extractAuditContext } from 'src/shared/http/request-context';
import { ChatMessageDto } from './chat-message.dto';
import { ChatTranscriptionService } from './chat-transcription.service';
import {
  CopilotInsightsQueryDto,
  CreateChatSessionDto,
  PaginationQueryDto,
  StreamChatMessageDto,
} from './copilot-dtos';
import {
  type CopilotInsightCard,
  CopilotInsightsService,
} from './copilot-insights.service';
import {
  CopilotSessionsService,
  StaleSessionException,
  StreamAbortedError,
} from './copilot-sessions.service';
import { MODEL_REQUEST_TIMEOUT_MS } from './expense-model.provider';
import { PendingProposalLimitException } from './proposal-quota';
import {
  type SessionTurnResult,
  TransactionChatService,
} from './transaction-chat.service';

export type StreamErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'STALE_SESSION'
  | 'RATE_LIMITED'
  | 'TIMEOUT'
  | 'MODEL_UNAVAILABLE'
  | 'INTERNAL';

const STRICT_PIPE = new ValidationPipe({
  transform: true,
  whitelist: true,
  forbidNonWhitelisted: true,
});

function mapStreamErrorCode(error: unknown, timedOut: boolean): StreamErrorCode {
  if (timedOut) {
    return 'TIMEOUT';
  }
  if (error instanceof BadRequestException) {
    return 'INVALID_INPUT';
  }
  if (error instanceof NotFoundException) {
    return 'NOT_FOUND';
  }
  if (error instanceof StaleSessionException || error instanceof ConflictException) {
    return 'STALE_SESSION';
  }
  if (error instanceof PendingProposalLimitException) {
    return 'RATE_LIMITED';
  }
  if (error instanceof HttpException) {
    const status = error.getStatus();
    if (status === HttpStatus.TOO_MANY_REQUESTS) return 'RATE_LIMITED';
    if (status === HttpStatus.BAD_REQUEST) return 'INVALID_INPUT';
    if (status === HttpStatus.NOT_FOUND) return 'NOT_FOUND';
    if (status === HttpStatus.CONFLICT) return 'STALE_SESSION';
    if (status === HttpStatus.SERVICE_UNAVAILABLE) return 'MODEL_UNAVAILABLE';
  }
  if (error instanceof ServiceUnavailableException) {
    return 'MODEL_UNAVAILABLE';
  }
  if (error instanceof Error && error.name === 'TimeoutError') {
    return 'TIMEOUT';
  }
  return 'INTERNAL';
}

function extractProposalIds(reply: unknown): string[] {
  if (!reply || typeof reply !== 'object') {
    return [];
  }
  const record = reply as Record<string, unknown>;
  if (
    (record.kind === 'proposal' || record.kind === 'action_proposal') &&
    typeof record.proposalId === 'string'
  ) {
    return [record.proposalId];
  }
  if (record.kind === 'action_options' && Array.isArray(record.options)) {
    return record.options
      .map(opt =>
        opt && typeof opt === 'object' && typeof (opt as Record<string, unknown>).proposalId === 'string'
          ? ((opt as Record<string, unknown>).proposalId as string)
          : null,
      )
      .filter((id): id is string => id !== null);
  }
  return [];
}

function waitForDrain(res: Response, signal: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    if (signal.aborted || res.destroyed || res.writableEnded) {
      resolve(false);
      return;
    }
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onClose);
      signal.removeEventListener('abort', onAbort);
    };
    const onDrain = () => {
      cleanup();
      resolve(true);
    };
    const onClose = () => {
      cleanup();
      resolve(false);
    };
    const onAbort = () => {
      cleanup();
      resolve(false);
    };
    res.once('drain', onDrain);
    res.once('close', onClose);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

@ApiTags('transaction-chat')
@ApiBearerAuth()
@Controller('transaction-chat')
export class TransactionChatController {
  constructor(
    private readonly chat: TransactionChatService,
    private readonly transcriptions: ChatTranscriptionService,
    private readonly sessions: CopilotSessionsService,
    private readonly insights: CopilotInsightsService,
  ) {}

  @Post('sessions')
  @HttpCode(201)
  @ApiOperation({ summary: 'Create a new copilot chat session' })
  @ApiResponse({ status: 201, description: 'Chat session created at revision 0' })
  @ApiResponse({ status: 400, description: 'Unexpected request fields' })
  @ApiResponse({ status: 401, description: 'Missing or invalid access token' })
  @ApiResponse({ status: 403, description: 'Account pending deletion (read-only grace period)' })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded' })
  createSession(
    @ActiveUserId() userId: string,
    @Body(STRICT_PIPE) _body: CreateChatSessionDto,
  ) {
    return this.sessions.createSession(userId);
  }

  @Get('sessions')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'List caller chat sessions ordered by newest activity' })
  @ApiResponse({ status: 200, description: 'Paginated list of chat sessions' })
  @ApiResponse({ status: 400, description: 'Invalid pagination parameters' })
  @ApiResponse({ status: 401, description: 'Missing or invalid access token' })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded' })
  listSessions(
    @ActiveUserId() userId: string,
    @Query(STRICT_PIPE) query: PaginationQueryDto,
  ) {
    return this.sessions.listSessions(userId, query.page ?? 1, query.pageSize ?? 20);
  }

  @Get('sessions/:id')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Get a chat session and its paginated structured turn summaries' })
  @ApiResponse({ status: 200, description: 'Session detail with chronological turn summaries' })
  @ApiResponse({ status: 400, description: 'Invalid UUID or pagination parameters' })
  @ApiResponse({ status: 401, description: 'Missing or invalid access token' })
  @ApiResponse({ status: 404, description: 'Session not found' })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded' })
  getSession(
    @ActiveUserId() userId: string,
    @Param('id', ParseUUIDPipe) sessionId: string,
    @Query(STRICT_PIPE) query: PaginationQueryDto,
  ) {
    return this.sessions.getSession(
      userId,
      sessionId,
      query.page ?? 1,
      query.pageSize ?? 20,
    );
  }

  @Delete('sessions/:id')
  @HttpCode(204)
  @ApiOperation({ summary: 'Delete a chat session and its linked unconfirmed/receipt previews' })
  @ApiResponse({ status: 204, description: 'Session deleted' })
  @ApiResponse({ status: 400, description: 'Invalid UUID' })
  @ApiResponse({ status: 401, description: 'Missing or invalid access token' })
  @ApiResponse({ status: 403, description: 'Account pending deletion (read-only grace period)' })
  @ApiResponse({ status: 404, description: 'Session not found' })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded' })
  deleteSession(
    @ActiveUserId() userId: string,
    @Param('id', ParseUUIDPipe) sessionId: string,
  ) {
    return this.sessions.deleteSession(userId, sessionId);
  }

  @Get('insights')
  @Header('Cache-Control', 'no-store')
  @ApiOperation({ summary: 'Get deterministic proactive spending insights from Analytics' })
  @ApiResponse({ status: 200, description: 'Up to three ordered insight cards (budget, spike, unbudgeted)' })
  @ApiResponse({ status: 400, description: 'Missing or invalid IANA timeZone' })
  @ApiResponse({ status: 401, description: 'Missing or invalid access token' })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded' })
  @ApiResponse({ status: 503, description: 'Analytics temporarily unavailable' })
  getInsights(
    @ActiveUserId() userId: string,
    @Query(STRICT_PIPE) query: CopilotInsightsQueryDto,
  ) {
    return this.insights.getInsights(userId, query.timeZone);
  }

  @Post('transcriptions')
  @HttpCode(200)
  @ApiOperation({ summary: 'Transcribe short Brazilian Portuguese audio clip for chat composer' })
  @ApiResponse({ status: 200, description: 'Transcribed text' })
  @ApiResponse({ status: 401, description: 'Missing or invalid access token' })
  @ApiResponse({ status: 403, description: 'Account pending deletion (read-only grace period)' })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded' })
  transcribe(
    @ActiveUserId() userId: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.transcriptions.transcribe(userId, req, res);
  }

  @Post('messages')
  @HttpCode(200)
  @ApiOperation({ summary: 'Prepare a chat reply or preview (legacy JSON or session-aware TurnResult)' })
  @ApiResponse({ status: 200, description: 'ChatReply (sessionless) or TurnResult (session-aware)' })
  @ApiResponse({ status: 400, description: 'Invalid input or partial session envelope' })
  @ApiResponse({ status: 401, description: 'Missing or invalid access token' })
  @ApiResponse({ status: 403, description: 'Account pending deletion (read-only grace period)' })
  @ApiResponse({ status: 404, description: 'Session not found' })
  @ApiResponse({ status: 409, description: 'STALE_SESSION revision mismatch' })
  @ApiResponse({ status: 429, description: 'Quota or pending proposal cap exceeded' })
  @ApiResponse({ status: 503, description: 'Model provider unavailable' })
  prepare(
    @ActiveUserId() userId: string,
    @Body(STRICT_PIPE) input: ChatMessageDto,
    @Req() req: Request,
  ) {
    return this.chat.prepare(userId, input, extractAuditContext(req), {
      route: '/transaction-chat/messages',
    });
  }

  @Post('stream')
  @HttpCode(200)
  @ApiProduces('text/event-stream')
  @ApiOperation({
    summary: 'Authenticated SSE stream for session-aware chat prepare',
    description:
      'Streams typed SSE frames: delta, insight, proposal, done, error. Pre-header errors return JSON 400/401/403/404/409/429.',
  })
  @ApiResponse({
    status: 200,
    description: 'SSE stream emitting delta, insight, proposal, done, or terminal error frames',
  })
  @ApiResponse({ status: 400, description: 'Invalid input or missing session envelope' })
  @ApiResponse({ status: 401, description: 'Missing or invalid access token' })
  @ApiResponse({ status: 403, description: 'Account pending deletion (read-only grace period)' })
  @ApiResponse({ status: 404, description: 'Session not found' })
  @ApiResponse({ status: 409, description: 'STALE_SESSION revision mismatch' })
  @ApiResponse({ status: 429, description: 'Quota or throttle limit exceeded before headers' })
  async stream(
    @ActiveUserId() userId: string,
    @Body(STRICT_PIPE) input: StreamChatMessageDto,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const controller = new AbortController();
    let timedOut = false;
    let headersFlushed = false;
    let disconnected = false;
    const emittedInsights = new Set<string>();

    const onDisconnect = () => {
      disconnected = true;
      if (!controller.signal.aborted) {
        controller.abort();
      }
    };
    const onResClose = () => {
      if (!res.writableEnded) {
        onDisconnect();
      }
    };

    req.on('aborted', onDisconnect);
    res.on('close', onResClose);

    const deadlineTimer = setTimeout(() => {
      timedOut = true;
      if (!controller.signal.aborted) {
        controller.abort();
      }
    }, MODEL_REQUEST_TIMEOUT_MS);

    const writeFrame = async (event: string, payload: unknown): Promise<boolean> => {
      if (disconnected || res.destroyed || res.writableEnded) {
        return false;
      }
      const line = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
      const ok = res.write(line);
      if (!ok) {
        return waitForDrain(res, controller.signal);
      }
      return true;
    };

    let insightsPromise: Promise<CopilotInsightCard[]> | undefined;

    try {
      const result = (await this.chat.prepare(userId, input, extractAuditContext(req), {
        route: '/transaction-chat/stream',
        signal: controller.signal,
        onAdmitted: async () => {
          res.status(200);
          res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store, no-transform');
          res.setHeader('X-Accel-Buffering', 'no');
          res.flushHeaders();
          headersFlushed = true;

          await writeFrame('delta', { text: 'Preparing…' });

          insightsPromise = this.insights
            .getInsights(userId, input.timeZone)
            .then(r => r.items)
            .catch(() => []);
        },
      })) as SessionTurnResult;

      if (controller.signal.aborted || disconnected || res.writableEnded) {
        return;
      }

      // Emit any proactive insight cards that resolved before completion, deduplicated by kind+month.
      if (insightsPromise) {
        const cards = await Promise.race([
          insightsPromise,
          new Promise<CopilotInsightCard[]>(resolve => setTimeout(() => resolve([]), 50)),
        ]);
        for (const card of cards) {
          if (controller.signal.aborted || disconnected) return;
          const key = `${card.kind}:${card.month}`;
          if (emittedInsights.has(key)) continue;
          emittedInsights.add(key);
          const written = await writeFrame('insight', { card });
          if (!written) return;
        }
      }

      const proposalIds = extractProposalIds(result.reply);
      if (proposalIds.length > 0) {
        const written = await writeFrame('proposal', { proposalIds });
        if (!written) return;
      }

      await writeFrame('done', {
        sessionId: result.sessionId,
        revision: result.revision,
        reply: result.reply,
      });

      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } catch (error) {
      if (!headersFlushed) {
        // Let NestJS global exception filter format pre-header HTTP errors as JSON.
        throw error;
      }

      if (disconnected && !timedOut) {
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
        return;
      }

      if (error instanceof StreamAbortedError && !timedOut) {
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
        return;
      }

      const code = mapStreamErrorCode(error, timedOut);
      if (!res.writableEnded && !res.destroyed) {
        res.write(`event: error\ndata: ${JSON.stringify({ code })}\n\n`);
        res.end();
      }
    } finally {
      clearTimeout(deadlineTimer);
      req.off('aborted', onDisconnect);
      res.off('close', onResClose);
    }
  }

  @Post('proposals/:proposalId/confirm')
  @HttpCode(200)
  @ApiOperation({ summary: 'Explicitly confirm a pending chat preview proposal' })
  @ApiResponse({ status: 200, description: 'Action receipt (replayed within 24h)' })
  @ApiResponse({ status: 400, description: 'Invalid proposal UUID' })
  @ApiResponse({ status: 401, description: 'Missing or invalid access token' })
  @ApiResponse({ status: 403, description: 'Account pending deletion (read-only grace period)' })
  @ApiResponse({ status: 404, description: 'Proposal not found or invalidated' })
  @ApiResponse({ status: 409, description: 'Proposal expired or underlying target changed' })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded' })
  confirm(@ActiveUserId() userId: string, @Param('proposalId', ParseUUIDPipe) proposalId: string) {
    return this.chat.confirm(userId, proposalId);
  }
}
