import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsTimeZone,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import { ExpenseDraft, INTENT_KINDS, IntentKind, MAX_COMBINED_STEPS } from './expense-intent';

export class ChatDraft extends ExpenseDraft {
  @IsOptional()
  @IsIn(['create_expense', 'create_income'])
  kind?: 'create_expense' | 'create_income';

  @IsOptional()
  @IsUUID()
  bankAccountId?: string;

  @IsOptional()
  @IsUUID()
  categoryId?: string;
}

export class StepProgressDto {
  @IsInt()
  @Min(1)
  @Max(MAX_COMBINED_STEPS)
  current: number;

  @IsInt()
  @Min(2)
  @Max(MAX_COMBINED_STEPS)
  total: number;
}

export class QueuedChatStepDto extends ExpenseDraft {
  @IsIn(INTENT_KINDS)
  kind: IntentKind;

  @IsOptional()
  @IsIn(['INCOME', 'OUTCOME'])
  transactionType?: 'INCOME' | 'OUTCOME';

  @IsOptional()
  @IsIn(['CHECKING', 'INVESTMENT', 'CASH'])
  accountType?: 'CHECKING' | 'INVESTMENT' | 'CASH';

  @IsOptional()
  @Matches(/^#[0-9a-f]{6}$/i)
  color?: string;

  @IsOptional()
  @IsInt()
  @Min(-2_147_483_647)
  @Max(2_147_483_647)
  openingCents?: number;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  targetName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  targetAccount?: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  targetDate?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2_147_483_647)
  targetAmountCents?: number;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  endDate?: string;
}

export class BaseChatMessageDto {
  @IsOptional()
  @IsBoolean()
  correction?: boolean;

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

  @IsOptional()
  @IsUUID()
  deleteExpenseId?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => QueuedChatStepDto)
  queuedStep?: QueuedChatStepDto;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_COMBINED_STEPS - 1)
  @ValidateNested({ each: true })
  @Type(() => QueuedChatStepDto)
  remainingSteps?: QueuedChatStepDto[];

  @IsOptional()
  @ValidateNested()
  @Type(() => StepProgressDto)
  stepProgress?: StepProgressDto;
}

export class ChatMessageDto extends BaseChatMessageDto {
  @IsOptional()
  @IsUUID()
  sessionId?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  expectedRevision?: number;
}
