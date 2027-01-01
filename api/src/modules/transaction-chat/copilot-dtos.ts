import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsTimeZone, IsUUID, Max, Min } from 'class-validator';
import { BaseChatMessageDto } from './chat-message.dto';

export class CreateChatSessionDto {}

export class CancelChatSessionDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  expectedRevision?: number;
}

export class PaginationQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(50)
  pageSize?: number = 20;
}

export class CopilotInsightsQueryDto {
  @IsTimeZone()
  timeZone: string;
}

export class StreamChatMessageDto extends BaseChatMessageDto {
  @IsUUID()
  sessionId: string;

  @IsInt()
  @Min(0)
  expectedRevision: number;
}
