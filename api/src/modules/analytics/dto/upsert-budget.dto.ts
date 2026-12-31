import { IsNumber, IsPositive, Max } from 'class-validator';

export class UpsertBudgetDto {
  @IsNumber({ maxDecimalPlaces: 2 })
  @IsPositive()
  @Max(1_000_000_000)
  monthlyLimit: number;
}
