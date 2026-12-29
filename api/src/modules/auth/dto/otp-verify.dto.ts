import { IsEmail, IsNotEmpty, IsString, Matches } from 'class-validator';
import { NormalizeEmail } from 'src/shared/email';

export class OtpVerifyDto {
  @NormalizeEmail()
  @IsString()
  @IsNotEmpty()
  @IsEmail()
  email: string;

  @Matches(/^\d{6}$/, { message: 'Code must be a 6-digit number' })
  code: string;
}
