import { Equals, IsEmail, IsNotEmpty, Matches } from 'class-validator';

export class ConfirmAccountDeletionDto {
  @Matches(/^\d{6}$/, { message: 'Code must be a 6-digit number' })
  code: string;

  @Equals('DELETE', { message: 'Type DELETE to confirm account deletion' })
  confirmation: string;
}

export class ReactivateAccountDto {
  @IsNotEmpty()
  @IsEmail()
  email: string;

  @Matches(/^\d{6}$/, { message: 'Code must be a 6-digit number' })
  code: string;
}
