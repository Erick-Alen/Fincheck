import { IsString, IsNotEmpty, IsEmail, MinLength } from 'class-validator';
import { NormalizeEmail } from 'src/shared/email';

export class SignUpDto {
  //ordem dos pipes não tem importância
  @IsString()
  @IsNotEmpty()
  name: string;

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
