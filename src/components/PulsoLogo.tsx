import React from "react";

interface PulsoLogoProps {
  size?: number;
}

/**
 * Marca do ClinicFlow (quadrado azul com a linha de pulso). O nome do componente e a classe
 * `pulso-mascote` ficam como estão para não mexer em todas as telas e estilos que já os usam.
 */
export const PulsoLogo: React.FC<PulsoLogoProps> = ({ size = 22 }) => {
  const px = Math.round(size * 1.35);
  return <img className="pulso-mascote" src="/clinicflow.svg" width={px} height={px} alt="" aria-hidden="true" draggable={false} />;
};
