import { Type } from 'class-transformer';
import { IsIn, IsOptional, IsString, IsTimeZone, IsUUID, MaxLength, MinLength, ValidateNested } from 'class-validator';
import { ExpenseDraft } from './expense-intent';

export class ChatDraft extends ExpenseDraft {
  @IsOptional()
  @IsUUID()
  bankAccountId?: string;

  @IsOptional()
  @IsUUID()
  categoryId?: string;
}

export class ChatMessageDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  message?: string;

  @IsTimeZone()
  timeZone: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => ChatDraft)
  draft?: ChatDraft;

  @IsOptional()
  @IsIn(['name', 'amountCents', 'dateText', 'accountName', 'categoryName'])
  missingField?: keyof ExpenseDraft;
}
