import { IsEmail, IsNotEmpty, IsString, MinLength } from 'class-validator';
import { NormalizeEmail } from 'src/shared/email';

export class SigninDto {
  @NormalizeEmail()
  @IsString()
  @IsNotEmpty()
  @IsEmail()
  email: string;

  // @IsString({message: 'Senha precisa ser uma string'})
  @IsString()
  @IsNotEmpty()
  @MinLength(8)
  password: string;
}
