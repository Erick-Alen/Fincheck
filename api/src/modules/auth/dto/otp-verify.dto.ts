import { IsEmail, IsNotEmpty, Matches } from 'class-validator';

export class OtpVerifyDto {
  @IsNotEmpty()
  @IsEmail()
  email: string;

  @Matches(/^\d{6}$/, { message: 'Code must be a 6-digit number' })
  code: string;
}
