import { InternalServerErrorException } from '@nestjs/common';
import { plainToInstance, Type } from 'class-transformer';
import { IsArray, IsDateString, IsDefined, IsEnum, IsHexColor, IsIn, IsNumber, IsOptional, IsString, IsUUID, ValidateNested, validateSync } from 'class-validator';
import { BankAccountType } from '../bank-accounts/entities/BankAccount';
import { TransactionType } from '../transactions/entities/Transaction';

export class AccountValues {
  @IsString()
  name: string;

  @IsNumber()
  initialBalance: number;

  @IsEnum(BankAccountType)
  type: BankAccountType;

  @IsHexColor()
  color: string;
}

export class TransactionValues {
  @IsString()
  name: string;

  @IsNumber()
  value: number;

  @IsDateString()
  date: string;

  @IsUUID()
  bankAccountId: string;

  @IsOptional()
  @IsUUID()
  categoryId: string | null;

  @IsOptional()
  @IsString()
  bankAccountName?: string;

  @IsOptional()
  @IsString()
  categoryName?: string | null;

  @IsIn([TransactionType.INCOME, TransactionType.OUTCOME])
  type: TransactionType;
}

export class AccountChange {
  @IsUUID()
  id: string;

  @IsDefined()
  @ValidateNested()
  @Type(() => AccountValues)
  before: AccountValues;

  @IsOptional()
  @ValidateNested()
  @Type(() => AccountValues)
  next?: AccountValues;

  @IsOptional()
  @IsArray()
  @IsUUID(undefined, { each: true })
  linkedIds?: string[];
}

export class TransactionChange {
  @IsUUID()
  id: string;

  @IsDefined()
  @ValidateNested()
  @Type(() => TransactionValues)
  before: TransactionValues;

  @IsOptional()
  @ValidateNested()
  @Type(() => TransactionValues)
  next?: TransactionValues;
}

export function readActionPayload<T extends object>(model: new () => T, value: unknown): T {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InternalServerErrorException('Invalid chat proposal.');
  }
  const payload = plainToInstance(model, value);
  if (validateSync(payload, { whitelist: true, forbidNonWhitelisted: true }).length) {
    throw new InternalServerErrorException('Invalid chat proposal.');
  }
  return payload;
}
