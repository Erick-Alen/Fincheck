import { Body, Controller, HttpCode, Param, ParseUUIDPipe, Post, ValidationPipe } from '@nestjs/common';
import { ActiveUserId } from 'src/shared/decorators/ActiveUserId';
import { ChatMessageDto } from './chat-message.dto';
import { TransactionChatService } from './transaction-chat.service';

@Controller('transaction-chat')
export class TransactionChatController {
  constructor(private readonly chat: TransactionChatService) {}

  @Post('messages')
  @HttpCode(200)
  prepare(
    @ActiveUserId() userId: string,
    @Body(new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }))
    input: ChatMessageDto,
  ) {
    return this.chat.prepare(userId, input);
  }

  @Post('proposals/:proposalId/confirm')
  @HttpCode(200)
  confirm(@ActiveUserId() userId: string, @Param('proposalId', ParseUUIDPipe) proposalId: string) {
    return this.chat.confirm(userId, proposalId);
  }
}
