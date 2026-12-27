import { IsEmail, IsNotEmpty } from 'class-validator';

export class OtpRequestDto {
  @IsStringOrEmail()
  email: string;
}

function IsStringOrEmail() {
  return function (target: object, propertyKey: string | symbol) {
    IsNotEmpty()(target, propertyKey);
    IsEmail()(target, propertyKey);
  };
}
