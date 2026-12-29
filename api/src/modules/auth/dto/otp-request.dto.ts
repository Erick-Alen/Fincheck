import { IsEmail, IsNotEmpty, IsString } from 'class-validator';
import { NormalizeEmail } from 'src/shared/email';

export class OtpRequestDto {
  @NormalizeEmail()
  @IsString()
  @IsNotEmpty()
  @IsEmail()
  email: string;
}
