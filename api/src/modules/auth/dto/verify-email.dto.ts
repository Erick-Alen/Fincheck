import { IsEmail, IsNotEmpty, IsString, Matches, MinLength } from 'class-validator';
import { NormalizeEmail } from 'src/shared/email';

export class VerifyEmailDto {
  @NormalizeEmail()
  @IsString()
  @IsNotEmpty()
  @IsEmail()
  email: string;

  @IsString()
  @Matches(/^\d{6}$/, { message: 'Code must be a 6-digit number' })
  code: string;

  @IsString()
  @IsNotEmpty()
  @MinLength(8)
  password: string;
}
