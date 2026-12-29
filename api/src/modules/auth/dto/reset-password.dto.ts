import { IsEmail, IsNotEmpty, IsString, Matches, MinLength } from 'class-validator';
import { NormalizeEmail } from 'src/shared/email';

export class ResetPasswordDto {
  @NormalizeEmail()
  @IsString()
  @IsNotEmpty()
  @IsEmail()
  email: string;

  @IsString()
  @Matches(/^\d{6}$/)
  code: string;

  @IsString()
  @IsNotEmpty()
  @MinLength(8)
  password: string;
}
