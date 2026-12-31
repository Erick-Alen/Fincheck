import { Body, Controller, HttpCode, Param, ParseUUIDPipe, Post, Req, Res, ValidationPipe } from '@nestjs/common';
import type { Request, Response } from 'express';
import { ActiveUserId } from 'src/shared/decorators/ActiveUserId';
import { extractAuditContext } from 'src/shared/http/request-context';
import { ChatMessageDto } from './chat-message.dto';
import { ChatTranscriptionService } from './chat-transcription.service';
import { TransactionChatService } from './transaction-chat.service';

@Controller('transaction-chat')
export class TransactionChatController {
  constructor(
    private readonly chat: TransactionChatService,
    private readonly transcriptions: ChatTranscriptionService,
  ) {}

  @Post('transcriptions')
  @HttpCode(200)
  transcribe(
    @ActiveUserId() userId: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.transcriptions.transcribe(userId, req, res);
  }

  @Post('messages')
  @HttpCode(200)
  prepare(
    @ActiveUserId() userId: string,
    @Body(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }))
    input: ChatMessageDto,
    @Req() req: Request,
  ) {
    return this.chat.prepare(userId, input, extractAuditContext(req));
  }

  @Post('proposals/:proposalId/confirm')
  @HttpCode(200)
  confirm(@ActiveUserId() userId: string, @Param('proposalId', ParseUUIDPipe) proposalId: string) {
    return this.chat.confirm(userId, proposalId);
  }
}
