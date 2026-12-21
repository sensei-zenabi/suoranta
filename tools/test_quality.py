import unittest
import numpy as np
from quality import check_fields, MISSING
from snow_normal import permanent_ice


class QualityTests(unittest.TestCase):
  def test_fixed_sample(self):
    np.testing.assert_array_equal(permanent_ice(np.array([10, 10, 4]), np.array([300, 450, 300])),
                                  [True, False, False])

  def test_air(self):
    a = np.zeros((5, 721, 1440), dtype='i2')
    a[0] = 100
    self.assertEqual(check_fields(a, False)['mean'], 1)
    for k, bad in enumerate([MISSING, 32000, 100, -100, -2]):
      a[k, 30, 30] = bad
      with self.assertRaises(ValueError):
        check_fields(a, False)
      a[k, 30, 30] = 0

  def test_ocean(self):
    a = np.zeros((5, 720, 1440), dtype='i2')
    a[:, :240] = MISSING
    self.assertEqual(check_fields(a, True)['coverage'], 66.67)
    self.assertIn('warning', check_fields(a, True, {'coverage': 70}))
    a[:, :360] = MISSING
    self.assertIn('warning', check_fields(a, True))
    a[:, :600] = MISSING
    with self.assertRaises(ValueError):
      check_fields(a, True)


if __name__ == '__main__':
  unittest.main()
